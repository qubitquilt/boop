package auth

// BOOP-279a: the platform-admin SSO flow.
//
//	GET  /auth/admin/login     → redirect to the configured
//	                             OIDC issuer with state +
//	                             nonce cookies
//	GET  /auth/admin/callback  → code exchange, ID-token
//	                             verify (signature, exp,
//	                             audience, nonce), lookup
//	                             by subject or verified
//	                             email in platform_admins,
//	                             mint boop_admin_session,
//	                             302 to the admin UI
//	POST /auth/admin/logout    → revoke jti + clear cookie
//
// Mirrors the BOOP-250 tenant OAuth route pattern but with
// two deliberate differences: the IdP is a generic OIDC
// provider (not GitHub's App-bound OAuth), and a caller who
// verifies but has no platform_admins row gets a 403 page
// rendered HERE — the non-admin path never reaches the
// admin UI, so the UI has no "you are not an admin" state
// to get wrong.
//
// The minted cookie (boop_admin_session) is distinct from
// the tenant boop_session so the two UIs never collide; the
// RequireSession middleware falls back to it for the
// /api/admin/* surface (BOOP-279d's data path runs through
// the same-origin proxy with this cookie).

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// AdminSessionCookieName is the platform-admin session
// cookie. Distinct from SessionCookieName (boop_session) so
// an operator signed into both UIs carries two cookies and
// neither UI's logout touches the other's session.
const AdminSessionCookieName = "boop_admin_session"

// adminStateCookieName / adminNonceCookieName carry the
// CSRF state and the OIDC nonce from login to callback.
// SameSite=Lax for the same reason as the tenant flow's
// boop_oauth_state: the callback navigation is a top-level
// redirect from the IdP, and Strict cookies are not
// attached to cross-site navigations.
const (
	adminStateCookieName = "boop_admin_oauth_state"
	adminNonceCookieName = "boop_admin_oauth_nonce"
	// adminReturnCookieName carries the ?return= deep link
	// from login to callback: the IdP only echoes code +
	// state on its redirect, so the round trip has to ride
	// in a cookie (validated with the same safeReturnPath
	// rule on both ends).
	adminReturnCookieName = "boop_admin_oauth_return"
)

// adminOAuthTTL bounds the login round trip. Same 10-minute
// number as the tenant flow.
const adminOAuthTTL = 10 * time.Minute

// adminOIDCIdentity is the slice of the verified ID token
// (plus UserInfo when present) the callback needs.
type adminOIDCIdentity struct {
	Subject       string
	Email         string
	EmailVerified bool
	Name          string
}

// adminOIDCAPI is the IdP surface the admin flow needs. An
// interface so tests swap a fake in without standing up an
// OIDC provider (the tenant flow's githubOAuthAPI pattern).
type adminOIDCAPI interface {
	// AuthorizeURL builds the login redirect: the issuer's
	// authorization endpoint with client_id, redirect_uri,
	// state, and nonce.
	AuthorizeURL(redirectURI, state, nonce string) (string, error)

	// ExchangeIDToken swaps the ?code= for a verified ID
	// token. The returned identity carries the token's
	// subject and (when the provider exposes them) the
	// verified email + display name. nonce must match the
	// ID token's nonce claim.
	ExchangeIDToken(ctx context.Context, code, redirectURI, nonce string) (adminOIDCIdentity, error)
}

// adminOIDCClient is the production adminOIDCAPI backed by
// go-oidc. Discovery runs lazily on first use and the
// provider is cached for the process lifetime — discovery
// at boot would make the receiver's startup depend on the
// IdP being up.
type adminOIDCClient struct {
	issuer       string
	clientID     string
	clientSecret string

	mu       sync.Mutex
	provider *oidc.Provider
	oauth2   *oauth2.Config
	verifier *oidc.IDTokenVerifier
}

func newAdminOIDCClient(issuer, clientID, clientSecret string) *adminOIDCClient {
	return &adminOIDCClient{issuer: issuer, clientID: clientID, clientSecret: clientSecret}
}

// adminProvider discovers the issuer's endpoints and caches
// them. A discovery failure is returned (not cached) so a
// transient IdP outage at first login retries on the next
// request instead of poisoning the process.
func (c *adminOIDCClient) adminProvider(ctx context.Context) (*oidc.Provider, *oauth2.Config, *oidc.IDTokenVerifier, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.provider != nil {
		return c.provider, c.oauth2, c.verifier, nil
	}
	provider, err := oidc.NewProvider(ctx, c.issuer)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("auth: admin oidc: discover issuer %q: %w", c.issuer, err)
	}
	oauth2Cfg := &oauth2.Config{
		ClientID:     c.clientID,
		ClientSecret: c.clientSecret,
		Endpoint:     provider.Endpoint(),
	}
	verifier := provider.Verifier(&oidc.Config{ClientID: c.clientID})
	c.provider, c.oauth2, c.verifier = provider, oauth2Cfg, verifier
	return provider, oauth2Cfg, verifier, nil
}

// AuthorizeURL builds the login redirect. The nonce rides
// as the standard `nonce` auth-request parameter; the
// callback verifies it against the ID token's nonce claim
// (go-oidc deliberately leaves that check to the caller).
func (c *adminOIDCClient) AuthorizeURL(redirectURI, state, nonce string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, cfg, _, err := c.adminProvider(ctx)
	if err != nil {
		return "", err
	}
	return cfg.AuthCodeURL(state, oauth2.SetAuthURLParam("nonce", nonce)) +
		"&redirect_uri=" + url.QueryEscape(redirectURI), nil
}

// ExchangeIDToken swaps the authorization code for a
// verified ID token and projects the claims the callback
// consumes. The email is taken from the ID token's email
// claim when present and verified; otherwise the UserInfo
// endpoint is consulted (some issuers only put email in
// userinfo). An unverified email is reported as
// EmailVerified=false so the callback's store lookup
// receives "" for it — an unverified address must never
// match a platform_admins row.
func (c *adminOIDCClient) ExchangeIDToken(ctx context.Context, code, redirectURI, nonce string) (adminOIDCIdentity, error) {
	provider, cfg, verifier, err := c.adminProvider(ctx)
	if err != nil {
		return adminOIDCIdentity{}, err
	}
	cfg.RedirectURL = redirectURI
	tok, err := cfg.Exchange(ctx, code)
	if err != nil {
		return adminOIDCIdentity{}, fmt.Errorf("auth: admin oidc: exchange code: %w", err)
	}
	rawIDToken, ok := tok.Extra("id_token").(string)
	if !ok || rawIDToken == "" {
		return adminOIDCIdentity{}, errors.New("auth: admin oidc: token response carried no id_token")
	}
	idToken, err := verifier.Verify(ctx, rawIDToken)
	if err != nil {
		return adminOIDCIdentity{}, fmt.Errorf("auth: admin oidc: verify id_token: %w", err)
	}
	if idToken.Nonce == "" || subtle.ConstantTimeCompare([]byte(idToken.Nonce), []byte(nonce)) != 1 {
		return adminOIDCIdentity{}, errors.New("auth: admin oidc: id_token nonce mismatch")
	}
	var claims struct {
		Email         string `json:"email"`
		EmailVerified bool   `json:"email_verified"`
		Name          string `json:"name"`
	}
	if err := idToken.Claims(&claims); err != nil {
		return adminOIDCIdentity{}, fmt.Errorf("auth: admin oidc: decode id_token claims: %w", err)
	}
	identity := adminOIDCIdentity{
		Subject:       idToken.Subject,
		Email:         claims.Email,
		EmailVerified: claims.EmailVerified,
		Name:          claims.Name,
	}
	if !identity.EmailVerified {
		if info, ierr := provider.UserInfo(ctx, oauth2.StaticTokenSource(tok)); ierr == nil {
			var ui struct {
				Email         string `json:"email"`
				EmailVerified bool   `json:"email_verified"`
			}
			if uerr := info.Claims(&ui); uerr == nil && ui.EmailVerified {
				identity.Email = ui.Email
				identity.EmailVerified = true
			}
		}
	}
	if !identity.EmailVerified {
		identity.Email = ""
	}
	return identity, nil
}

// AdminLogin is GET /auth/admin/login. It seeds the state +
// nonce cookies and redirects to the IdP's authorization
// endpoint. An optional ?return=<path> rides through to the
// callback so the middleware's redirect round trip
// (BOOP-279d) lands the admin where they started.
func (h *Handler) AdminLogin(w http.ResponseWriter, r *http.Request) {
	oidcAPI, err := h.adminOIDC()
	if err != nil {
		h.logger.Warn("admin login: not configured", "err", err)
		http.Error(w, "admin SSO not configured", http.StatusServiceUnavailable)
		return
	}
	if h.cfg.AdminSessions == nil {
		http.Error(w, "admin SSO not configured", http.StatusServiceUnavailable)
		return
	}
	// The optional ?return= must be a safe same-origin
	// admin path. Rejecting (400) instead of silently
	// dropping a crafted value keeps the middleware's
	// redirect round trip honest — the only legitimate
	// producer is RequireSession's own /login?return=
	// shape.
	returnPath := ""
	if raw := r.URL.Query().Get("return"); raw != "" {
		returnPath = safeReturnPath(raw)
		if returnPath == "" {
			http.Error(w, "invalid return path", http.StatusBadRequest)
			return
		}
	}
	state, err := randomHex(32)
	if err != nil {
		h.logger.Error("admin login: mint state", "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	nonce, err := randomHex(32)
	if err != nil {
		h.logger.Error("admin login: mint nonce", "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	setAdminFlowCookie(w, adminStateCookieName, state)
	setAdminFlowCookie(w, adminNonceCookieName, nonce)
	if returnPath != "" {
		setAdminFlowCookie(w, adminReturnCookieName, returnPath)
	}
	target, err := oidcAPI.AuthorizeURL(h.adminRedirectURI(r), state, nonce)
	if err != nil {
		h.logger.Error("admin login: authorize url", "err", err)
		http.Error(w, "oidc discovery failed", http.StatusBadGateway)
		return
	}
	http.Redirect(w, r, target, http.StatusFound)
}

// AdminCallback is GET /auth/admin/callback. The IdP
// redirects here with ?code=&state=. On success the browser
// carries a boop_admin_session cookie and lands on the
// admin UI (BOOP_ADMIN_UI_URL + /tenants, or the ?return=
// path); a verified caller without a platform_admins row
// gets the 403 page.
func (h *Handler) AdminCallback(w http.ResponseWriter, r *http.Request) {
	oidcAPI, err := h.adminOIDC()
	if err != nil {
		h.logger.Warn("admin callback: not configured", "err", err)
		http.Error(w, "admin SSO not configured", http.StatusServiceUnavailable)
		return
	}
	if h.cfg.AdminSessions == nil || h.cfg.Store == nil {
		http.Error(w, "admin SSO not configured", http.StatusServiceUnavailable)
		return
	}
	if !h.adminStateMatches(w, r) {
		http.Error(w, "invalid state", http.StatusBadRequest)
		return
	}
	nonce := adminFlowCookieValue(r, adminNonceCookieName)
	if nonce == "" {
		http.Error(w, "missing nonce", http.StatusBadRequest)
		return
	}
	code := r.URL.Query().Get("code")
	if code == "" {
		http.Error(w, "missing code", http.StatusBadRequest)
		return
	}
	identity, err := oidcAPI.ExchangeIDToken(r.Context(), code, h.adminRedirectURI(r), nonce)
	if err != nil {
		h.logger.Error("admin callback: exchange id_token", "err", err)
		http.Error(w, "oidc token exchange failed", http.StatusBadGateway)
		return
	}
	if identity.Subject == "" {
		h.logger.Error("admin callback: id_token subject missing")
		http.Error(w, "oidc token exchange failed", http.StatusBadGateway)
		return
	}
	// The email only participates in the store lookup when
	// the IdP verified it — an unverified address must never
	// match a platform_admins row. The production
	// adminOIDCClient already blanks unverified emails; the
	// handler re-checks so the contract holds regardless of
	// the client implementation.
	lookupEmail := ""
	if identity.EmailVerified {
		lookupEmail = identity.Email
	}
	admin, err := h.cfg.Store.GetPlatformAdminBySubOrEmail(r.Context(), identity.Subject, lookupEmail)
	if err != nil {
		if errors.Is(err, store.ErrUnknownPlatformAdmin) {
			// The 403 page the ticket names. Rendered
			// receiver-side: the non-admin path never
			// touches the admin UI.
			h.logger.Warn("admin callback: not a platform admin", "subject", identity.Subject, "email", identity.Email)
			writeNotPlatformAdminPage(w)
			return
		}
		h.logger.Error("admin callback: platform admin lookup", "subject", identity.Subject, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	// Refresh the identity fields the IdP just showed us so
	// the settings page (BOOP-287e) renders current values.
	// added_at / added_by are preserved by the store upsert —
	// a login never re-stamps the grant. The email only
	// refreshes when verified. Best-effort: a failed refresh
	// logs and proceeds on the stored row.
	freshEmail := admin.Email
	if identity.EmailVerified {
		freshEmail = identity.Email
	}
	if admin.Email != freshEmail || admin.DisplayName != identity.Name {
		upd := admin
		upd.Email = freshEmail
		upd.DisplayName = identity.Name
		if _, err := h.cfg.Store.UpsertPlatformAdmin(r.Context(), upd); err != nil {
			h.logger.Warn("admin callback: refresh identity", "subject", identity.Subject, "err", err)
		}
	}
	token, err := h.cfg.AdminSessions.MintAdminSession(identity.Subject)
	if err != nil {
		h.logger.Error("admin callback: mint admin session", "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	setAdminSessionCookie(w, token)
	// The flow cookies are single-use; drop them so a
	// replayed callback URL cannot pass the checks twice.
	// The return cookie (set by AdminLogin — the IdP never
	// echoes the param) is consumed here for the landing
	// target and cleared with the rest.
	returnPath := safeReturnPath(adminFlowCookieValue(r, adminReturnCookieName))
	clearAdminFlowCookie(w, adminStateCookieName)
	clearAdminFlowCookie(w, adminNonceCookieName)
	clearAdminFlowCookie(w, adminReturnCookieName)
	h.logger.Info("admin sso login", "subject", identity.Subject, "email", identity.Email)
	http.Redirect(w, r, h.adminLandingPath(r, returnPath), http.StatusFound)
}

// AdminLogout is POST /auth/admin/logout. Mirrors Logout
// (BOOP-250c) against the admin cookie: revoke the jti,
// clear the cookie.
func (h *Handler) AdminLogout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "logout requires POST", http.StatusMethodNotAllowed)
		return
	}
	if h.cfg.AdminSessions != nil {
		if cookie, err := r.Cookie(AdminSessionCookieName); err == nil && cookie.Value != "" {
			// Best-effort, same as the tenant logout: an
			// expired or tampered cookie is already
			// unusable, so skipping its revocation
			// changes nothing.
			if claims, err := h.cfg.AdminSessions.Verify(cookie.Value); err != nil {
				h.logger.Debug("admin logout: cookie did not verify", "err", err)
			} else {
				h.cfg.AdminSessions.Revoke(claims.ID, claims.ExpiresAt.Time)
				h.logger.Info("admin logout", "jti", claims.ID, "subject", claims.Subject)
			}
		}
	}
	clearAdminSessionCookie(w)
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("logged out"))
}

// adminOIDC returns the IdP client: the test-injected one
// when set, else the production client built from the
// config. A missing issuer / client id is a 503 at request
// time, not a boot failure — the receiver must ship
// (webhooks keep flowing) while the admin SSO is still
// unconfigured.
func (h *Handler) adminOIDC() (adminOIDCAPI, error) {
	if h.cfg.AdminOIDCClient != nil {
		return h.cfg.AdminOIDCClient, nil
	}
	if h.cfg.AdminOIDCIssuer == "" || h.cfg.AdminOIDCClientID == "" {
		return nil, errors.New("auth: BOOP_ADMIN_OIDC_ISSUER / BOOP_ADMIN_OIDC_CLIENT_ID are unset")
	}
	return newAdminOIDCClient(h.cfg.AdminOIDCIssuer, h.cfg.AdminOIDCClientID, h.cfg.AdminOIDCClientSecret), nil
}

// adminRedirectURI computes the OAuth redirect_uri for the
// admin callback. PUBLIC_API_URL wins when set (the
// registered callback URL must match); the admin UI URL is
// not used here — the callback lives on the receiver origin
// and the same-origin proxy forwards /auth/admin/* to it.
func (h *Handler) adminRedirectURI(r *http.Request) string {
	if h.cfg.PublicBaseURL != "" {
		return strings.TrimSuffix(h.cfg.PublicBaseURL, "/") + "/auth/admin/callback"
	}
	scheme := "https"
	if r.TLS == nil {
		if p := r.Header.Get("X-Forwarded-Proto"); p != "" {
			scheme = p
		} else {
			scheme = "http"
		}
	}
	return scheme + "://" + r.Host + "/auth/admin/callback"
}

// adminLandingPath resolves where a successful login lands.
// The return path rides the flow cookie AdminLogin set (the
// IdP never echoes the query param) and is re-validated
// here; otherwise the configured admin UI origin + /tenants,
// or plain /tenants on the same origin.
func (h *Handler) adminLandingPath(r *http.Request, returnPath string) string {
	if p := safeReturnPath(returnPath); p != "" {
		return p
	}
	if base := strings.TrimSuffix(h.cfg.AdminUIURL, "/"); base != "" {
		return base + "/tenants"
	}
	return "/tenants"
}

// safeReturnPath accepts only same-origin absolute paths
// under the admin surface: they must start with "/" (not
// "//", which browsers parse as scheme-relative), carry no
// scheme/host, and land under one of the gated prefixes so
// a crafted ?return= cannot bounce someone elsewhere.
// Anything else falls back to the default landing.
func safeReturnPath(raw string) string {
	if raw == "" || !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "" || u.Host != "" || u.Fragment != "" {
		return ""
	}
	p := u.Path
	for _, prefix := range []string{"/tenants", "/metrics", "/audit", "/billing", "/settings"} {
		if p == prefix || strings.HasPrefix(p, prefix+"/") {
			return raw
		}
	}
	return ""
}

// adminStateMatches compares the ?state= query param
// against the boop_admin_oauth_state cookie in constant
// time and clears the cookie either way. Missing on either
// side is a mismatch.
func (h *Handler) adminStateMatches(w http.ResponseWriter, r *http.Request) bool {
	cookie, err := r.Cookie(adminStateCookieName)
	if err != nil || cookie.Value == "" {
		clearAdminFlowCookie(w, adminStateCookieName)
		return false
	}
	state := r.URL.Query().Get("state")
	ok := subtle.ConstantTimeCompare([]byte(cookie.Value), []byte(state)) == 1
	if !ok {
		clearAdminFlowCookie(w, adminStateCookieName)
	}
	return ok
}

// adminFlowCookieValue reads one of the short-lived flow
// cookies. No clear here — each reader clears only the
// cookie it consumed, and the nonce reader leaves the
// clearing to the success/failure paths.
func adminFlowCookieValue(r *http.Request, name string) string {
	cookie, err := r.Cookie(name)
	if err != nil {
		return ""
	}
	return cookie.Value
}

// setAdminFlowCookie writes a login-flow cookie. Guards
// match the tenant flow's: HttpOnly, Secure, SameSite=Lax,
// Path=/auth/ (only the login + callback read it), 10-minute
// life.
func setAdminFlowCookie(w http.ResponseWriter, name, value string) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/auth/",
		MaxAge:   int(adminOAuthTTL.Seconds()),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
}

// clearAdminFlowCookie expires one login-flow cookie.
func clearAdminFlowCookie(w http.ResponseWriter, name string) {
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

// setAdminSessionCookie writes the admin session JWT:
// HttpOnly, Secure, SameSite=Strict, Path=/ (the whole
// admin UI + the proxied /api/admin/* reads it), 24h
// MaxAge matching the JWT. Secure is hardcoded like every
// cookie in this package; browsers exempt localhost, so
// the http://localhost:3001 dev loop still works.
func setAdminSessionCookie(w http.ResponseWriter, token string) {
	http.SetCookie(w, &http.Cookie{
		Name:     AdminSessionCookieName,
		Value:    token,
		Path:     "/",
		MaxAge:   int(SessionJWTTTL.Seconds()),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
}

// clearAdminSessionCookie expires the admin session cookie.
func clearAdminSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     AdminSessionCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
}

// writeNotPlatformAdminPage renders the 403 the ticket
// names: a plain, clear "not a platform admin" page. The
// styling budget matches the tenant flow's writeNotMemberPage
// — the admin UI never sees this caller.
func writeNotPlatformAdminPage(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusForbidden)
	page := `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Not a platform admin — BoopPr</title></head>
<body>
<h1>Not a platform admin</h1>
<p>You signed in successfully, but your account is not on the
BoopPr platform-admin allow list. Ask an operator to add your
account (see docs/operations.md, "Seeding platform admins"),
then sign in again.</p>
</body>
</html>`
	_, _ = io.WriteString(w, page)
}
