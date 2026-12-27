package auth

// BOOP-24: the GitHub OAuth user flow.
//
// A tenant member signs in through the per-tenant GitHub
// App's OAuth surface (the same App whose install landed in
// BOOP-23). Login resolves the slug to the tenants row,
// mints a CSRF nonce into a short-lived cookie, records the
// slug in a second cookie, and redirects to GitHub's
// authorize endpoint with the App's client_id. GitHub calls
// back on the static /auth/callback with ?code=&state=; the
// callback verifies the state against the cookie, reads the
// tenant back out of its own cookie (BOOP-86), exchanges the
// code for a user access token (client_secret decrypted from
// the KMS envelope BOOP-23 stored), fetches the user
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

	"github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TenantCallbackPath is the tenant flow's static OAuth
// callback (BOOP-86). One registered callback URL serves every
// tenant because the slug rides the boop_oauth_tenant cookie
// instead of the path.
//
// Exported for the same reason as AdminCallbackPath: main.go
// registers it on the mux and redirectURI builds the redirect_uri
// from it, so the route and the redirect_uri read one value.
// A literal that drifted between the two would send GitHub to a
// path this receiver does not serve, and every tenant sign-in
// would fail on its last step — the admin flow's bug, in the
// other direction.
const TenantCallbackPath = "/auth/callback"

// oauthStateCookieName carries the CSRF nonce from login to
// callback. SameSite=Lax (not Strict) is deliberate: the
// callback navigation arrives as a top-level redirect from
// github.com, and Strict cookies are not attached to
// cross-site navigations — the state check would never see
// its own cookie. Lax still blocks the CSRF shapes that
// matter here (cross-site form POSTs) because those are
// not top-level navigations.
const oauthStateCookieName = "boop_oauth_state"

// oauthTenantCookieName carries the tenant slug from login to
// callback (BOOP-86). It used to be a path segment —
// /auth/tenant/<slug>/callback — but GitHub matches
// redirect_uri exactly against the callback URLs registered on
// the App, so a per-tenant path needs one registration per
// tenant and cannot serve a tenant that does not exist yet.
// The slug moved into this host-only cookie instead, leaving
// /auth/callback as the single static callback every tenant
// shares.
//
// It cannot ride the state parameter: the callback uses the
// slug to pick the tenant AND to pick the client_secret it
// decrypts for the code exchange, so a client-controlled slug
// would let an attacker choose whose credentials the exchange
// runs against. A cookie the login handler writes server-side
// is not attacker-controlled.
//
// Same guards as the state cookie; Path=/auth/ so the callback
// can read it and nothing else can.
const oauthTenantCookieName = "boop_oauth_tenant"

// oauthStateTTL bounds the login round trip. A user has 10
// minutes between clicking "Sign in with GitHub" and GitHub
// calling back; anything older is rejected and the user
// restarts the login. Short TTL keeps a leaked state cookie
// nearly worthless.
const oauthStateTTL = 10 * time.Minute

// GitHubUser is the slice of GET /user the receiver needs.
// login and avatar_url refresh the membership row so a
// GitHub rename does not strand stale values on the
// members list (the same rule the BOOP-23 install path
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

	// OrgMembership resolves the caller's role in an org
	// (GET /orgs/{org}/memberships/{username}). BOOP-87
	// admits a platform admin on the answer: role == "admin"
	// means the user owns the org.
	//
	// The caller's own token answers the question, but it
	// can only answer it if the App carries the org Members
	// permission. A GitHub App's user-to-server token
	// inherits the App's installation permissions, so an
	// App that requests no organization permissions gets
	// 403 "Resource not accessible by integration" — see
	// docs/secrets.md#github-app-setup-walkthrough.
	OrgMembership(ctx context.Context, accessToken, org, username string) (string, error)
}

// Config carries the collaborators the auth handlers need.
// Sessions must be the same SessionManager the webhook
// handler and the middleware use — the revocation list is
// per-instance.
type Config struct {
	Sessions *SessionManager
	Store    *store.Store
	KMS      kms.Provider
	// PublicBaseURL is the externally reachable tenant
	// origin (PUBLIC_API_URL). When set, the OAuth
	// redirect_uri is <base>/auth/callback; when empty the
	// handler derives it from the incoming request. GitHub
	// requires the redirect_uri to match the callback URL
	// registered on the App, so a stable value here is the
	// operator-friendly path.
	PublicBaseURL string

	// GitHubEndpoints says where OAuth traffic goes. The zero
	// value reaches real GitHub. main.go builds it once from
	// BOOP_GITHUB_BASE_URL so the tenant flow, the admin flow,
	// and the App client all resolve the same host — they used
	// to carry four unrelated hardcoded URL strings that could
	// disagree. Tests pass an httptest server's URL.
	GitHubEndpoints github.Endpoints

	// AdminSessions is the BOOP-36 platform-admin session
	// manager — a SECOND SessionManager instance signed with
	// BOOP_ADMIN_SESSION_JWT_SECRET. Distinct instance (not
	// just a distinct cookie) so the tenant and admin
	// secrets and revocation lists never mix. Nil disables
	// the admin surface: RequireSession falls back to
	// nothing and the SSO routes 503.
	AdminSessions *SessionManager

	// BOOP-87: the admin flow signs in through the SAME
	// GitHub OAuth surface the tenant flow uses — the
	// BoopPr GitHub App's client_id + client_secret
	// (BOOP_PLATFORM_OAUTH_CLIENT_ID / _SECRET, the pair
	// the free-signup install flow already reads). There is
	// no IdP to configure and no platform_admins row to
	// seed: admission is GitHub org ownership.
	//
	// Unset client id = admin SSO disabled (the login route
	// 503s; everything else boots). The secret rides
	// OpenBao; the id is a public value.
	AdminGitHubClientID     string
	AdminGitHubClientSecret string

	// AdminUIURL is the admin UI origin (BOOP_ADMIN_UI_URL).
	// Two things derive from it:
	//
	//   - A successful admin login 302s to <AdminUIURL>/tenants.
	//     Empty keeps the redirect same-origin (/tenants).
	//   - The admin callback's redirect_uri is
	//     <AdminUIURL> + AdminCallbackPath (BOOP-87). The
	//     admin UI proxies /auth/* to the receiver
	//     same-origin, so the admin UI origin IS the callback
	//     origin GitHub registers. PublicBaseURL is the TENANT
	//     origin and would point the admin flow at
	//     app.booppr.com — wrong host. The path is the admin
	//     one, not the tenant flow's /auth/callback: both
	//     console origins reach this receiver, so the path is
	//     what selects the handler. Empty falls back to the
	//     request's own host.
	AdminUIURL string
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
	// rbac is the BOOP-25 membership cache behind
	// RequireTenantRole: 60s TTL, LRU-bounded. Built
	// unconditionally; a nil store still 503s before the
	// cache is ever consulted.
	rbac *rbacCache
	// meTenants is the BOOP-78 live-membership cache
	// behind MeTenants: keyed by user id, 60s TTL.
	// Built unconditionally in NewHandler; a nil-cache
	// Handler (tests constructing Handler{} literally)
	// lazily builds on first use.
	meTenants *userTenantCache
	// cliCodes is the BOOP-46 loopback exchange-code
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
		gh:        newGitHubOAuthClient(cfg.GitHubEndpoints),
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
	// BOOP-46: the CLI's loopback leg rides the same login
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
	// BOOP-86: the slug rides a cookie, not the URL path, so
	// redirect_uri is the one static /auth/callback every
	// tenant shares. Set it AFTER the tenant is known good —
	// an unresolvable slug never gets a cookie.
	http.SetCookie(w, &http.Cookie{
		Name:     oauthTenantCookieName,
		Value:    slug,
		Path:     "/auth/",
		MaxAge:   int(oauthStateTTL.Seconds()),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
	target := h.gh.AuthorizeURL(tenant.GitHubAppClientID, h.redirectURI(r), nonce)
	http.Redirect(w, r, target, http.StatusFound)
}

// Callback is GET /auth/callback. GitHub redirects here with
// ?code=&state= after the user approves (or already has
// approved) the App. The tenant comes from the
// boop_oauth_tenant cookie Login seeded, not the URL — one
// static callback serves every tenant (BOOP-86). On success
// the browser carries a boop_session cookie and lands on
// /t/<slug>/home.
func (h *Handler) Callback(w http.ResponseWriter, r *http.Request) {
	if h.cfg.Store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	// State first, then the slug. The state check is the CSRF
	// gate; nothing else should run for a request that fails
	// it.
	if !h.stateMatches(w, r) {
		http.Error(w, "invalid state", http.StatusBadRequest)
		return
	}
	slug, err := r.Cookie(oauthTenantCookieName)
	if err != nil || slug.Value == "" {
		// No slug cookie means this callback did not come
		// from a Login on this browser. There is no default
		// tenant to fall through to — every tenant has its
		// own App credentials, so guessing one would attempt
		// the code exchange against the wrong tenant.
		http.Error(w, "missing tenant context", http.StatusBadRequest)
		return
	}
	tenantSlug := slug.Value
	tenant, err := h.cfg.Store.LookupTenantBySlug(r.Context(), tenantSlug)
	if err != nil {
		if !errors.Is(err, store.ErrUnknownTenant) {
			h.logger.Error("callback tenant lookup", "slug", tenantSlug, "err", err)
		}
		http.Error(w, "unknown tenant", http.StatusNotFound)
		return
	}
	code := r.URL.Query().Get("code")
	if code == "" {
		http.Error(w, "missing code", http.StatusBadRequest)
		return
	}
	if len(tenant.GitHubAppClientSecretEnc) == 0 {
		h.logger.Warn("callback: tenant has no encrypted client_secret", "slug", tenantSlug)
		http.Error(w, "tenant App OAuth not configured", http.StatusServiceUnavailable)
		return
	}
	clientSecret, err := h.decryptClientSecret(r.Context(), tenant)
	if err != nil {
		h.logger.Error("callback: decrypt client_secret", "slug", tenantSlug, "err", err)
		http.Error(w, "oauth backend unavailable", http.StatusServiceUnavailable)
		return
	}
	accessToken, err := h.gh.ExchangeCode(r.Context(), tenant.GitHubAppClientID, clientSecret, code, h.redirectURI(r))
	if err != nil {
		h.logger.Error("callback: exchange code", "slug", tenantSlug, "err", err)
		http.Error(w, "github token exchange failed", http.StatusBadGateway)
		return
	}
	user, err := h.gh.FetchUser(r.Context(), accessToken)
	if err != nil {
		h.logger.Error("callback: fetch user", "slug", tenantSlug, "err", err)
		http.Error(w, "github user fetch failed", http.StatusBadGateway)
		return
	}
	if user.ID == 0 {
		h.logger.Error("callback: github user id missing", "slug", tenantSlug)
		http.Error(w, "github user fetch failed", http.StatusBadGateway)
		return
	}
	m, err := h.cfg.Store.GetMembership(r.Context(), tenantSlug, user.ID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownMembership) {
			// The 403 "not a member" page the ticket
			// names. Deliberately does not leak whether
			// the tenant exists vs the membership is
			// missing — both render the same page shape
			// for an authenticated-looking GitHub user.
			h.logger.Warn("callback: not a member", "slug", tenantSlug, "github_user", user.Login, "github_user_id", user.ID)
			writeNotMemberPage(w, tenantSlug)
			return
		}
		h.logger.Error("callback: membership lookup", "slug", tenantSlug, "github_user_id", user.ID, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	// Refresh login + avatar from the fresh profile (the
	// Membership doc pins "updated on every authenticated
	// request") and stamp last_seen. Role stays the stored
	// one — GitHub is not the source of truth for RBAC.
	updated := store.Membership{
		TenantID:    tenantSlug,
		UserID:      user.ID,
		Role:        m.Role,
		GitHubLogin: user.Login,
		AvatarURL:   user.AvatarURL,
	}
	if _, err := h.cfg.Store.UpsertMembership(r.Context(), updated); err != nil {
		// Non-fatal: the session can proceed on the
		// stored row; a rename refresh failing is a
		// cosmetic loss, not an auth failure.
		h.logger.Warn("callback: refresh membership", "slug", tenantSlug, "github_user_id", user.ID, "err", err)
	}
	if err := h.cfg.Store.TouchMembershipLastSeen(r.Context(), tenantSlug, user.ID); err != nil {
		h.logger.Warn("callback: touch last seen", "slug", tenantSlug, "github_user_id", user.ID, "err", err)
	}
	// BOOP-46: CLI mode. The boop_cli_flow cookie marks the
	// login as a loopback hand-off; the browser never gets a
	// session — it relays the one-time exchange code to the
	// CLI's listener, which trades it (plus its CSRF state)
	// at POST cli-callback for the JWT.
	if cliClientID, cliState, cliPort, ok := readCLIFlowCookie(r); ok {
		clearCLIFlowCookie(w)
		h.clearFlowCookies(w)
		target, err := h.startCLIExchange(tenantSlug, user.ID, m.Role, cliClientID, cliState, cliPort)
		if err != nil {
			h.logger.Error("callback: cli exchange code", "slug", tenantSlug, "err", err)
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		h.logger.Info("cli oauth login", "slug", tenantSlug, "github_user", user.Login, "github_user_id", user.ID, "role", string(m.Role))
		http.Redirect(w, r, target, http.StatusFound)
		return
	}
	token, err := h.cfg.Sessions.Mint(tenantSlug, user.ID, m.Role)
	if err != nil {
		h.logger.Error("callback: mint session", "slug", tenantSlug, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	h.cfg.Sessions.SetCookie(w, token)
	// The flow cookies are single-use; drop them so a replayed
	// callback URL cannot pass the check twice.
	h.clearFlowCookies(w)
	h.logger.Info("oauth login", "slug", tenantSlug, "github_user", user.Login, "github_user_id", user.ID, "role", string(m.Role))
	http.Redirect(w, r, "/t/"+tenantSlug+"/home", http.StatusFound)
}

// stateMatches compares the ?state= query param against the
// boop_oauth_state cookie in constant time and clears the
// cookie either way. Missing on either side is a mismatch.
func (h *Handler) stateMatches(w http.ResponseWriter, r *http.Request) bool {
	cookie, err := r.Cookie(oauthStateCookieName)
	if err != nil || cookie.Value == "" {
		clearFlowCookie(w, oauthStateCookieName)
		return false
	}
	state := r.URL.Query().Get("state")
	ok := subtle.ConstantTimeCompare([]byte(cookie.Value), []byte(state)) == 1
	if !ok {
		clearFlowCookie(w, oauthStateCookieName)
	}
	return ok
}

// decryptClientSecret unwraps the per-tenant App's
// client_secret from the KMS envelope the BOOP-23 install
// path stored. The plaintext lives only in this request's
// memory — it is never logged and never persisted.
func (h *Handler) decryptClientSecret(ctx context.Context, tenant store.Tenant) (string, error) {
	if h.cfg.KMS == nil {
		return "", errors.New("auth: kms provider not configured")
	}
	pt, err := kms.Open(ctx, h.cfg.KMS, tenant.GitHubAppClientSecretEnc)
	if err != nil {
		return "", fmt.Errorf("auth: decrypt client_secret: %w", err)
	}
	return string(pt), nil
}

// redirectURI computes the OAuth redirect_uri for the tenant
// callback. PUBLIC_API_URL wins when set so the value does
// not wobble with proxy headers; otherwise the request's own
// host + forwarded proto is the best available answer (GitHub
// still enforces the registered-callback match, so a spoofed
// Host cannot redirect the code anywhere useful).
//
// The path is the static /auth/callback (BOOP-86) — the same
// string for every tenant, which is what lets one registered
// callback URL on the App serve all of them.
func (h *Handler) redirectURI(r *http.Request) string {
	return requestOrigin(r, h.cfg.PublicBaseURL) + TenantCallbackPath
}

// requestOrigin resolves the externally reachable origin for
// a redirect_uri. A configured base wins (stable across
// proxy headers); otherwise the request's own scheme + host,
// honouring X-Forwarded-Proto for the TLS-terminating hop.
func requestOrigin(r *http.Request, configuredBase string) string {
	if configuredBase != "" {
		return strings.TrimSuffix(configuredBase, "/")
	}
	scheme := "https"
	if r.TLS == nil {
		if p := r.Header.Get("X-Forwarded-Proto"); p != "" {
			scheme = p
		} else {
			scheme = "http"
		}
	}
	return scheme + "://" + r.Host
}

// clearFlowCookies expires the tenant flow's login cookies —
// the CSRF nonce and the tenant slug. Both are single-use.
func (h *Handler) clearFlowCookies(w http.ResponseWriter) {
	clearFlowCookie(w, oauthStateCookieName)
	clearFlowCookie(w, oauthTenantCookieName)
}

// clearFlowCookie expires one login-flow cookie.
func clearFlowCookie(w http.ResponseWriter, name string) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    "",
		Path:     "/auth/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
}

// writeNotMemberPage renders a self-contained Obsidian Dark 403
// page when a GitHub user signs in for a workspace they do not
// belong to.
func writeNotMemberPage(w http.ResponseWriter, slug string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusForbidden)
	page := `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not a member — BoopPr</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px;
    background: #0B0914;
    color: #F3F0FF;
    font: 400 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  main {
    width: 100%;
    max-width: 440px;
    background: #130F24;
    border: 1px solid #261E42;
    border-radius: 12px;
    padding: 28px;
  }
  .brand { font-size: 13px; font-weight: 600; color: #A78BFA; margin-bottom: 12px; letter-spacing: 0.02em; }
  h1 { margin: 0 0 10px; font-size: 22px; font-weight: 650; letter-spacing: -0.02em; }
  p { margin: 0 0 20px; color: #9CA3AF; }
  strong { color: #F3F0FF; }
  a {
    display: inline-block;
    padding: 9px 16px;
    border-radius: 8px;
    background: #8B5CF6;
    color: #FFFFFF;
    font-size: 14px;
    font-weight: 600;
    text-decoration: none;
  }
  a:hover { background: #7C3AED; }
</style>
</head>
<body>
<main>
  <div class="brand">BoopPr</div>
  <h1>Not a member</h1>
  <p>Your GitHub account is not a member of the <strong>` + htmlEscape(slug) + `</strong> workspace. Ask a workspace admin to add you, then sign in again.</p>
  <a href="/login">Back to sign in</a>
</main>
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

// githubOAuthClient is the production githubOAuthAPI backed by
// net/http. Its URLs come from github.Endpoints rather than
// literals here, so the OAuth flow and the App client cannot
// disagree about which host they are talking to.
type githubOAuthClient struct {
	endpoints github.Endpoints
	client    *http.Client
}

func newGitHubOAuthClient(endpoints github.Endpoints) *githubOAuthClient {
	return &githubOAuthClient{
		endpoints: endpoints,
		client:    &http.Client{Timeout: 10 * time.Second},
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
	return c.endpoints.AuthorizeURL() + "?" + q.Encode()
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
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoints.AccessTokenURL(), bytes.NewReader(body))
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
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.endpoints.UserURL(), nil)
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

// OrgMembership resolves the caller's role in an org.
//
// The caller's own user access token answers it — but only
// within the App's granted permissions. A GitHub App's
// user-to-server token inherits the App's installation
// permissions, so reading another user's org membership
// requires the org Members permission on the installation.
// Without it GitHub answers 403 "Resource not accessible by
// integration" and the admin sign-in fails closed with a
// 502. The BoopPr App shipped with repository permissions
// only, which is how qubitquilt/boop#371 happened; see
// docs/secrets.md#github-app-setup-walkthrough for the
// grant the App and its installation now need.
//
// 404 means "not a member" and 200 with role "" means
// "pending/left"; both are non-admin answers, so the caller
// treats any non-"admin" role as a denial.
func (c *githubOAuthClient) OrgMembership(ctx context.Context, accessToken, org, username string) (string, error) {
	endpoint := c.endpoints.OrgMembershipURL(org, username)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", fmt.Errorf("auth: org membership: request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := c.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("auth: org membership: get: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return "", nil
	}
	if resp.StatusCode != http.StatusOK {
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return "", fmt.Errorf("auth: org membership: status %d: %s", resp.StatusCode, string(respBody))
	}
	var membership struct {
		State string `json:"state"`
		Role  string `json:"role"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&membership); err != nil {
		return "", fmt.Errorf("auth: org membership: decode: %w", err)
	}
	// A pending invite is not membership. Answer "" so the
	// caller denies.
	if membership.State != "active" {
		return "", nil
	}
	return membership.Role, nil
}
