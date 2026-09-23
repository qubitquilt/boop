package auth

// BOOP-250a: the GitHub OAuth user flow.
//
// A tenant member signs in through the per-tenant GitHub
// App's OAuth surface (the same App whose install landed in
// BOOP-241). Login resolves the slug to the tenants row,
// mints a CSRF nonce into a short-lived cookie, and
// redirects to GitHub's authorize endpoint with the App's
// client_id. GitHub calls back with ?code=&state=; the
// callback verifies the state against the cookie, exchanges
// the code for a user access token (client_secret decrypted
// from the KMS envelope BOOP-241 stored), fetches the user
// profile, checks tenant_memberships(github_user_id), and
// issues the session JWT cookie — the same shape the
// install flow produces — before redirecting to
// /t/<slug>/home.
//
// A GitHub user without a membership row for <slug> gets a
// 403 "not a member" page, not a session.

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// oauthStateCookieName carries the CSRF nonce from login to
// callback. SameSite=Lax (not Strict) is deliberate: the
// callback navigation arrives as a top-level redirect from
// github.com, and Strict cookies are not attached to
// cross-site navigations — the state check would never see
// its own cookie. Lax still blocks the CSRF shapes that
// matter here (cross-site form POSTs) because those are
// not top-level navigations.
const oauthStateCookieName = "boop_oauth_state"

// oauthStateTTL bounds the login round trip. A user has 10
// minutes between clicking "Sign in with GitHub" and GitHub
// calling back; anything older is rejected and the user
// restarts the login. Short TTL keeps a leaked state cookie
// nearly worthless.
const oauthStateTTL = 10 * time.Minute

// GitHubUser is the slice of GET /user the receiver needs.
// login and avatar_url refresh the membership row so a
// GitHub rename does not strand stale values on the
// members list (the same rule the BOOP-241 install path
// follows).
type GitHubUser struct {
	ID        int64  `json:"id"`
	Login     string `json:"login"`
	AvatarURL string `json:"avatar_url"`
}

// githubOAuthAPI is the GitHub surface the OAuth flow
// needs. An interface so tests swap a recording fake in
// without standing up a GitHub mock server.
type githubOAuthAPI interface {
	// AuthorizeURL builds the redirect target for the
	// login step: GitHub's authorize endpoint with
	// client_id, redirect_uri, and the CSRF state.
	AuthorizeURL(clientID, redirectURI, state string) string

	// ExchangeCode swaps the ?code= query param for a
	// user access token (POST /login/oauth/access_token).
	ExchangeCode(ctx context.Context, clientID, clientSecret, code, redirectURI string) (string, error)

	// FetchUser resolves the access token to the profile
	// (GET /user).
	FetchUser(ctx context.Context, accessToken string) (GitHubUser, error)
}

// Config carries the collaborators the auth handlers need.
// Sessions must be the same SessionManager the webhook
// handler and the middleware use — the revocation list is
// per-instance.
type Config struct {
	Sessions *SessionManager
	Store    *store.Store
	KMS      kms.Provider
	// PublicBaseURL is the externally reachable origin
	// (PUBLIC_API_URL). When set, the OAuth redirect_uri
	// is <base>/auth/tenant/<slug>/callback; when empty
	// the handler derives it from the incoming request.
	// GitHub requires the redirect_uri to match the
	// callback URL registered on the per-tenant App, so a
	// stable value here is the operator-friendly path.
	PublicBaseURL string

	// AdminSessions is the BOOP-279a platform-admin session
	// manager — a SECOND SessionManager instance signed with
	// BOOP_ADMIN_SESSION_JWT_SECRET. Distinct instance (not
	// just a distinct cookie) so the tenant and admin
	// secrets and revocation lists never mix. Nil disables
	// the admin surface: RequireSession falls back to
	// nothing and the SSO routes 503.
	AdminSessions *SessionManager

	// BOOP-279a OIDC IdP coordinates (BOOP_ADMIN_OIDC_*).
	// Issuer + client id are required for the flow to run;
	// the secret may be empty for IdPs that do not use one
	// (public clients). Unset issuer = admin SSO disabled
	// (the login route 503s; everything else boots).
	AdminOIDCIssuer       string
	AdminOIDCClientID     string
	AdminOIDCClientSecret string

	// AdminUIURL is the admin UI origin
	// (BOOP_ADMIN_UI_URL); a successful admin login 302s to
	// <AdminUIURL>/tenants. Empty keeps the redirect
	// same-origin (/tenants) — the same-origin proxy shape
	// (BOOP-279d).
	AdminUIURL string

	// AdminOIDCClient overrides the IdP client. Test-only.
	AdminOIDCClient adminOIDCAPI
}

// Handler serves the auth routes. main.go builds one and
// registers Login / Callback / Logout / Me plus the
// RequireSession / RequireTenantRole / RequirePlatformAdmin
// middleware chain the tenant + admin API routes wrap
// themselves in.
type Handler struct {
	cfg    Config
	logger *slog.Logger
	gh     githubOAuthAPI
	// rbac is the BOOP-251a membership cache behind
	// RequireTenantRole: 60s TTL, LRU-bounded. Built
	// unconditionally; a nil store still 503s before the
	// cache is ever consulted.
	rbac *rbacCache
	// meTenants is the BOOP-328 live-membership cache
	// behind MeTenants: keyed by user id, 60s TTL.
	// Built unconditionally in NewHandler; a nil-cache
	// Handler (tests constructing Handler{} literally)
	// lazily builds on first use.
	meTenants *userTenantCache
	// cliCodes is the BOOP-289 loopback exchange-code
	// store behind POST /auth/tenant/<slug>/cli-callback.
	cliCodes *cliFlowStore
}

// NewHandler wires the auth handlers. Sessions is required;
// Store and KMS may be nil (the handlers then 503 — the
// data-layer-disabled boot mode is legal).
func NewHandler(cfg Config, logger *slog.Logger) (*Handler, error) {
	if cfg.Sessions == nil {
		return nil, errors.New("auth: handler: Sessions manager is required")
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &Handler{
		cfg:       cfg,
		logger:    logger,
		gh:        newGitHubOAuthClient(),
		rbac:      newRBACCache(),
		meTenants: newUserTenantCache(),
		cliCodes:  newCLIFlowStore(),
	}, nil
}

// SetGitHubClient overrides the OAuth GitHub client.
// Test-only.
func (h *Handler) SetGitHubClient(c githubOAuthAPI) { h.gh = c }

// Login is GET /auth/tenant/{slug}/login. It resolves the
// tenant, seeds the CSRF cookie, and redirects to GitHub's
// authorize endpoint with the per-tenant App's client_id.
func (h *Handler) Login(w http.ResponseWriter, r *http.Request) {
	if h.cfg.Store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	slug := r.PathValue("slug")
	tenant, err := h.cfg.Store.LookupTenantBySlug(r.Context(), slug)
	if err != nil {
		if !errors.Is(err, store.ErrUnknownTenant) {
			h.logger.Error("login tenant lookup", "slug", slug, "err", err)
		}
		http.Error(w, "unknown tenant", http.StatusNotFound)
		return
	}
	if tenant.GitHubAppClientID == "" {
		// The tenant row exists but no per-tenant App
		// OAuth surface has been provisioned (e.g. a
		// seeded legacy tenant). GitHub cannot start an
		// OAuth flow without a client_id, so fail with
		// the operator-facing reason rather than a
		// redirect that 404s on GitHub's side.
		h.logger.Warn("login: tenant has no OAuth client_id", "slug", slug)
		http.Error(w, "tenant App OAuth not configured", http.StatusServiceUnavailable)
		return
	}
	nonce, err := randomHex(32)
	if err != nil {
		h.logger.Error("login: mint state", "slug", slug, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	// BOOP-289: the CLI's loopback leg rides the same login
	// route. Validate the loopback context and the tenant's
	// CLI allow-list before the GitHub redirect so a revoked
	// client id fails fast instead of after the round trip.
	cliClientID, cliState, cliPort, isCLI, cliErr := parseCLILoginQuery(r.URL.Query())
	if cliErr != nil {
		http.Error(w, "invalid cli login: "+cliErr.Error(), http.StatusBadRequest)
		return
	}
	if isCLI {
		if !tenantAllowsCLIClient(tenant, cliClientID) {
			h.logger.Warn("login: cli client not allowed", "slug", slug, "client_id", cliClientID)
			http.Error(w, "cli client not allowed for this tenant", http.StatusForbidden)
			return
		}
		setCLIFlowCookie(w, cliClientID, cliState, cliPort)
	}
	// SameSite=Lax is required (see oauthStateCookieName);
	// HttpOnly + Secure match the session cookie's guards.
	http.SetCookie(w, &http.Cookie{
		Name:     oauthStateCookieName,
		Value:    nonce,
		Path:     "/auth/",
		MaxAge:   int(oauthStateTTL.Seconds()),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
	target := h.gh.AuthorizeURL(tenant.GitHubAppClientID, h.redirectURI(r, slug), nonce)
	http.Redirect(w, r, target, http.StatusFound)
}

// Callback is GET /auth/tenant/{slug}/callback. GitHub
// redirects here with ?code=&state= after the user approves
// (or already has approved) the App. On success the browser
// carries a boop_session cookie and lands on
// /t/<slug>/home.
func (h *Handler) Callback(w http.ResponseWriter, r *http.Request) {
	if h.cfg.Store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	slug := r.PathValue("slug")
	tenant, err := h.cfg.Store.LookupTenantBySlug(r.Context(), slug)
	if err != nil {
		if !errors.Is(err, store.ErrUnknownTenant) {
			h.logger.Error("callback tenant lookup", "slug", slug, "err", err)
		}
		http.Error(w, "unknown tenant", http.StatusNotFound)
		return
	}
	if !h.stateMatches(w, r) {
		http.Error(w, "invalid state", http.StatusBadRequest)
		return
	}
	code := r.URL.Query().Get("code")
	if code == "" {
		http.Error(w, "missing code", http.StatusBadRequest)
		return
	}
	if len(tenant.GitHubAppClientSecretEnc) == 0 {
		h.logger.Warn("callback: tenant has no encrypted client_secret", "slug", slug)
		http.Error(w, "tenant App OAuth not configured", http.StatusServiceUnavailable)
		return
	}
	clientSecret, err := h.decryptClientSecret(r.Context(), tenant)
	if err != nil {
		h.logger.Error("callback: decrypt client_secret", "slug", slug, "err", err)
		http.Error(w, "oauth backend unavailable", http.StatusServiceUnavailable)
		return
	}
	accessToken, err := h.gh.ExchangeCode(r.Context(), tenant.GitHubAppClientID, clientSecret, code, h.redirectURI(r, slug))
	if err != nil {
		h.logger.Error("callback: exchange code", "slug", slug, "err", err)
		http.Error(w, "github token exchange failed", http.StatusBadGateway)
		return
	}
	user, err := h.gh.FetchUser(r.Context(), accessToken)
	if err != nil {
		h.logger.Error("callback: fetch user", "slug", slug, "err", err)
		http.Error(w, "github user fetch failed", http.StatusBadGateway)
		return
	}
	if user.ID == 0 {
		h.logger.Error("callback: github user id missing", "slug", slug)
		http.Error(w, "github user fetch failed", http.StatusBadGateway)
		return
	}
	m, err := h.cfg.Store.GetMembership(r.Context(), slug, user.ID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownMembership) {
			// The 403 "not a member" page the ticket
			// names. Deliberately does not leak whether
			// the tenant exists vs the membership is
			// missing — both render the same page shape
			// for an authenticated-looking GitHub user.
			h.logger.Warn("callback: not a member", "slug", slug, "github_user", user.Login, "github_user_id", user.ID)
			writeNotMemberPage(w, slug)
			return
		}
		h.logger.Error("callback: membership lookup", "slug", slug, "github_user_id", user.ID, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	// Refresh login + avatar from the fresh profile (the
	// Membership doc pins "updated on every authenticated
	// request") and stamp last_seen. Role stays the stored
	// one — GitHub is not the source of truth for RBAC.
	updated := store.Membership{
		TenantID:    slug,
		UserID:      user.ID,
		Role:        m.Role,
		GitHubLogin: user.Login,
		AvatarURL:   user.AvatarURL,
	}
	if _, err := h.cfg.Store.UpsertMembership(r.Context(), updated); err != nil {
		// Non-fatal: the session can proceed on the
		// stored row; a rename refresh failing is a
		// cosmetic loss, not an auth failure.
		h.logger.Warn("callback: refresh membership", "slug", slug, "github_user_id", user.ID, "err", err)
	}
	if err := h.cfg.Store.TouchMembershipLastSeen(r.Context(), slug, user.ID); err != nil {
		h.logger.Warn("callback: touch last seen", "slug", slug, "github_user_id", user.ID, "err", err)
	}
	// BOOP-289: CLI mode. The boop_cli_flow cookie marks the
	// login as a loopback hand-off; the browser never gets a
	// session — it relays the one-time exchange code to the
	// CLI's listener, which trades it (plus its CSRF state)
	// at POST cli-callback for the JWT.
	if cliClientID, cliState, cliPort, ok := readCLIFlowCookie(r); ok {
		clearCLIFlowCookie(w)
		clearStateCookie(w)
		target, err := h.startCLIExchange(slug, user.ID, m.Role, cliClientID, cliState, cliPort)
		if err != nil {
			h.logger.Error("callback: cli exchange code", "slug", slug, "err", err)
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		h.logger.Info("cli oauth login", "slug", slug, "github_user", user.Login, "github_user_id", user.ID, "role", string(m.Role))
		http.Redirect(w, r, target, http.StatusFound)
		return
	}
	token, err := h.cfg.Sessions.Mint(slug, user.ID, m.Role)
	if err != nil {
		h.logger.Error("callback: mint session", "slug", slug, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	h.cfg.Sessions.SetCookie(w, token)
	// The state cookie is single-use; drop it so a replayed
	// callback URL cannot pass the check twice.
	clearStateCookie(w)
	h.logger.Info("oauth login", "slug", slug, "github_user", user.Login, "github_user_id", user.ID, "role", string(m.Role))
	http.Redirect(w, r, "/t/"+slug+"/home", http.StatusFound)
}

// stateMatches compares the ?state= query param against the
// boop_oauth_state cookie in constant time and clears the
// cookie either way. Missing on either side is a mismatch.
func (h *Handler) stateMatches(w http.ResponseWriter, r *http.Request) bool {
	cookie, err := r.Cookie(oauthStateCookieName)
	if err != nil || cookie.Value == "" {
		clearStateCookie(w)
		return false
	}
	state := r.URL.Query().Get("state")
	ok := subtle.ConstantTimeCompare([]byte(cookie.Value), []byte(state)) == 1
	if !ok {
		clearStateCookie(w)
	}
	return ok
}

// decryptClientSecret unwraps the per-tenant App's
// client_secret from the KMS envelope the BOOP-241 install
// path stored. The plaintext lives only in this request's
// memory — it is never logged and never persisted.
func (h *Handler) decryptClientSecret(ctx context.Context, tenant store.Tenant) (string, error) {
	if h.cfg.KMS == nil {
		return "", errors.New("auth: kms provider not configured")
	}
	pt, err := h.cfg.KMS.Decrypt(ctx, tenant.GitHubAppClientSecretEnc)
	if err != nil {
		return "", fmt.Errorf("auth: decrypt client_secret: %w", err)
	}
	return string(pt), nil
}

// redirectURI computes the OAuth redirect_uri for the
// tenant's callback. PUBLIC_API_URL wins when set so the
// value does not wobble with proxy headers; otherwise the
// request's own host + forwarded proto is the best available
// answer (GitHub still enforces the registered-callback
// match, so a spoofed Host cannot redirect the code
// anywhere useful).
func (h *Handler) redirectURI(r *http.Request, slug string) string {
	if h.cfg.PublicBaseURL != "" {
		return strings.TrimSuffix(h.cfg.PublicBaseURL, "/") + "/auth/tenant/" + slug + "/callback"
	}
	scheme := "https"
	if r.TLS == nil {
		if p := r.Header.Get("X-Forwarded-Proto"); p != "" {
			scheme = p
		} else {
			scheme = "http"
		}
	}
	return scheme + "://" + r.Host + "/auth/tenant/" + slug + "/callback"
}

// clearStateCookie expires the CSRF nonce cookie.
func clearStateCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     oauthStateCookieName,
		Value:    "",
		Path:     "/auth/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
}

// writeNotMemberPage renders the 403 the ticket names: a
// plain, clear "not a member" page. No styling budget — the
// Next.js tenant UI (BOOP-280) replaces the Go-rendered
// surface wholesale in BOOP-288.
func writeNotMemberPage(w http.ResponseWriter, slug string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusForbidden)
	page := `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Not a member — BoopPr</title></head>
<body>
<h1>Not a member</h1>
<p>Your GitHub account is not a member of the <strong>` + htmlEscape(slug) + `</strong> workspace.
Ask a workspace admin to add you, then sign in again.</p>
</body>
</html>`
	_, _ = io.WriteString(w, page)
}

// htmlEscape escapes the few characters that matter for a
// slug dropped into an HTML body. Slugs are tenant ids the
// receiver itself provisioned from GitHub logins, but the
// page is the one place a hostile tenant id would render,
// so it gets escaped anyway.
func htmlEscape(s string) string {
	var buf bytes.Buffer
	for _, r := range s {
		switch r {
		case '&':
			buf.WriteString("&amp;")
		case '<':
			buf.WriteString("&lt;")
		case '>':
			buf.WriteString("&gt;")
		case '"':
			buf.WriteString("&quot;")
		case '\'':
			buf.WriteString("&#39;")
		default:
			buf.WriteRune(r)
		}
	}
	return buf.String()
}

// githubOAuthClient is the production githubOAuthAPI backed
// by net/http. The URLs are fields so a test can point them
// at httptest servers without a fake.
type githubOAuthClient struct {
	authorizeURL string
	tokenURL     string
	userURL      string
	client       *http.Client
}

func newGitHubOAuthClient() *githubOAuthClient {
	return &githubOAuthClient{
		authorizeURL: "https://github.com/login/oauth/authorize",
		tokenURL:     "https://github.com/login/oauth/access_token",
		userURL:      "https://api.github.com/user",
		client:       &http.Client{Timeout: 10 * time.Second},
	}
}

// AuthorizeURL builds the login redirect. GitHub Apps do
// not take a scope param (permissions ride on the App
// installation); client_id + redirect_uri + state is the
// complete surface.
func (c *githubOAuthClient) AuthorizeURL(clientID, redirectURI, state string) string {
	q := url.Values{}
	q.Set("client_id", clientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("state", state)
	return c.authorizeURL + "?" + q.Encode()
}

// tokenResponse mirrors POST /login/oauth/access_token.
// GitHub answers 200 with an error body on a rejected
// exchange, so both shapes are decoded and the error fields
// checked before access_token is trusted.
type tokenResponse struct {
	AccessToken      string `json:"access_token"`
	TokenType        string `json:"token_type"`
	Error            string `json:"error"`
	ErrorDescription string `json:"error_description"`
}

// ExchangeCode swaps the authorization code for a user
// access token.
func (c *githubOAuthClient) ExchangeCode(ctx context.Context, clientID, clientSecret, code, redirectURI string) (string, error) {
	body, err := json.Marshal(map[string]string{
		"client_id":     clientID,
		"client_secret": clientSecret,
		"code":          code,
		"redirect_uri":  redirectURI,
	})
	if err != nil {
		return "", fmt.Errorf("auth: exchange code: encode: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.tokenURL, bytes.NewReader(body))
	if err != nil {
		return "", fmt.Errorf("auth: exchange code: request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := c.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("auth: exchange code: post: %w", err)
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", fmt.Errorf("auth: exchange code: read: %w", err)
	}
	var tr tokenResponse
	if err := json.Unmarshal(respBody, &tr); err != nil {
		return "", fmt.Errorf("auth: exchange code: decode (status %d): %w", resp.StatusCode, err)
	}
	if tr.Error != "" {
		return "", fmt.Errorf("auth: exchange code: github: %s: %s", tr.Error, tr.ErrorDescription)
	}
	if tr.AccessToken == "" {
		return "", fmt.Errorf("auth: exchange code: empty access_token (status %d)", resp.StatusCode)
	}
	return tr.AccessToken, nil
}

// FetchUser resolves the access token to the GitHub
// profile.
func (c *githubOAuthClient) FetchUser(ctx context.Context, accessToken string) (GitHubUser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.userURL, nil)
	if err != nil {
		return GitHubUser{}, fmt.Errorf("auth: fetch user: request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := c.client.Do(req)
	if err != nil {
		return GitHubUser{}, fmt.Errorf("auth: fetch user: get: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return GitHubUser{}, fmt.Errorf("auth: fetch user: status %d: %s", resp.StatusCode, string(respBody))
	}
	var user GitHubUser
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&user); err != nil {
		return GitHubUser{}, fmt.Errorf("auth: fetch user: decode: %w", err)
	}
	return user, nil
}
