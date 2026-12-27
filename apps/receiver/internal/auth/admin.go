package auth

// BOOP-87: the platform-admin sign-in, on the GitHub OAuth
// flow the receiver already runs for tenants.
//
//	GET  /auth/admin/login     → seed the state (+ return)
//	                             cookies, redirect to GitHub
//	                             with the BoopPr App's
//	                             client_id
//	GET  /auth/admin/callback  → exchange the code, resolve
//	                             the GitHub profile, require
//	                             ownership of the admin org,
//	                             mint boop_admin_session,
//	                             302 to the admin UI
//	POST /auth/admin/logout    → revoke jti + clear cookie
//
// BOOP-36 shipped this against a configurable OIDC IdP. It was
// never configured, and after this change the coordinates are
// gone: GitHub is not an OIDC issuer
// (github.com/.well-known/openid-configuration is a 404), its
// OAuth response carries no id_token and no email_verified, and
// "who is a platform admin" is already answered by the qubitquilt
// org ownership table. Admission is therefore a membership check,
// not a database row — no IdP to provision and no platform_admins
// seed to maintain. A caller who signs in but does not own the org
// gets a 403 page rendered HERE: the non-admin path never reaches
// the admin UI, so the UI has no "you are not an admin" state to
// get wrong.
//
// The minted cookie (boop_admin_session) is distinct from the
// tenant boop_session so the two UIs never collide; the
// RequireSession middleware falls back to it for the
// /api/admin/* surface (BOOP-36's data path runs through
// the same-origin proxy with this cookie).

import (
	"crypto/subtle"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// AdminSessionCookieName is the platform-admin session
// cookie. Distinct from SessionCookieName (boop_session) so
// an operator signed into both UIs carries two cookies and
// neither UI's logout touches the other's session.
const AdminSessionCookieName = "boop_admin_session"

// adminStateCookieName carries the CSRF state from login to
// callback. SameSite=Lax for the same reason as the tenant
// flow's boop_oauth_state: the callback navigation is a
// top-level redirect from GitHub, and Strict cookies are not
// attached to cross-site navigations.
//
// There is no nonce cookie (BOOP-87): the flow moved from
// OIDC to GitHub OAuth, and GitHub's response carries no ID
// token to carry a nonce claim.
const (
	adminStateCookieName = "boop_admin_oauth_state"
	// adminReturnCookieName carries the ?return= deep link
	// from login to callback: GitHub only echoes code +
	// state on its redirect, so the round trip has to ride
	// in a cookie (validated with the same safeReturnPath
	// rule on both ends).
	adminReturnCookieName = "boop_admin_oauth_return"
)

// adminOAuthTTL bounds the login round trip. Same 10-minute
// number as the tenant flow.
const adminOAuthTTL = 10 * time.Minute

// adminOrg is the GitHub org whose owners are the platform
// admins (BOOP-87). Admission is org ownership — the same
// answer the receiver's install flow already trusts for
// tenant membership, and the place the platform already
// records who runs it. GitHub is authoritative here; the
// platform_admins table is not read by this flow.
const adminOrg = "qubitquilt"

// adminOrgRoleAdmin is the membership role that grants
// admission. GitHub reports "admin" for an org owner and
// "member" for everyone else; only "admin" opens the admin
// UI.
const adminOrgRoleAdmin = "admin"

// The admin flow's own paths. main.go registers these on the
// mux, and adminRedirectURI builds the OAuth redirect_uri from
// AdminCallbackPath — so the registration and the redirect_uri
// read the same value and cannot drift. A literal in main.go
// that disagreed with this constant would send GitHub to a path
// the mux does not serve, and every admin sign-in would fail on
// its last step; that is the bug AdminCallbackPath prevents.
const (
	AdminLoginPath    = "/auth/admin/login"
	AdminCallbackPath = "/auth/admin/callback"
	AdminLogoutPath   = "/auth/admin/logout"
)

// AdminLogin is GET /auth/admin/login. It seeds the state
// cookie and redirects to GitHub's authorize endpoint with the
// BoopPr App's client_id. An optional ?return=<path> rides
// through to the callback so the middleware's redirect round
// trip (BOOP-36) lands the admin where they started.
func (h *Handler) AdminLogin(w http.ResponseWriter, r *http.Request) {
	if !h.adminGitHubConfigured() {
		h.logger.Warn("admin login: not configured", "err", errAdminSSOUnconfigured)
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
	// No nonce cookie: GitHub's OAuth response carries no ID
	// token, so there is no nonce claim to check it against.
	// The state cookie is the whole CSRF story (same shape as
	// the tenant flow's boop_oauth_state).
	setAdminFlowCookie(w, adminStateCookieName, state)
	if returnPath != "" {
		setAdminFlowCookie(w, adminReturnCookieName, returnPath)
	}
	target := h.gh.AuthorizeURL(h.cfg.AdminGitHubClientID, h.adminRedirectURI(r), state)
	http.Redirect(w, r, target, http.StatusFound)
}

// AdminCallback is GET /auth/admin/callback. GitHub
// redirects here with ?code=&state=. On success the browser
// carries a boop_admin_session cookie and lands on the admin
// UI (BOOP_ADMIN_UI_URL + /tenants, or the ?return= path); a
// signed-in caller who does not own the admin org gets the
// 403 page.
func (h *Handler) AdminCallback(w http.ResponseWriter, r *http.Request) {
	if !h.adminGitHubConfigured() {
		h.logger.Warn("admin callback: not configured", "err", errAdminSSOUnconfigured)
		http.Error(w, "admin SSO not configured", http.StatusServiceUnavailable)
		return
	}
	if !h.adminStateMatches(w, r) {
		http.Error(w, "invalid state", http.StatusBadRequest)
		return
	}
	code := r.URL.Query().Get("code")
	if code == "" {
		http.Error(w, "missing code", http.StatusBadRequest)
		return
	}
	redirectURI := h.adminRedirectURI(r)
	accessToken, err := h.gh.ExchangeCode(r.Context(), h.cfg.AdminGitHubClientID, h.cfg.AdminGitHubClientSecret, code, redirectURI)
	if err != nil {
		h.logger.Error("admin callback: exchange code", "err", err)
		http.Error(w, "github token exchange failed", http.StatusBadGateway)
		return
	}
	user, err := h.gh.FetchUser(r.Context(), accessToken)
	if err != nil {
		h.logger.Error("admin callback: fetch user", "err", err)
		http.Error(w, "github user fetch failed", http.StatusBadGateway)
		return
	}
	if user.ID == 0 {
		h.logger.Error("admin callback: github user id missing")
		http.Error(w, "github user fetch failed", http.StatusBadGateway)
		return
	}
	// BOOP-87 admission rule: the caller must own the admin
	// org. Answered by the same fresh access token the
	// callback already holds, so no database row is consulted.
	// The App must still carry the org Members permission —
	// a GitHub App's user token inherits the App's
	// installation permissions — or GitHub 403s and this is a
	// 502. A GitHub error here is a 502 whatever its cause:
	// the caller cannot be admitted or denied from an unknown
	// answer, and failing open would hand the admin console to
	// anyone GitHub would not confirm.
	role, err := h.gh.OrgMembership(r.Context(), accessToken, adminOrg, user.Login)
	if err != nil {
		h.logger.Error("admin callback: org membership", "org", adminOrg, "github_user", user.Login, "err", err)
		http.Error(w, "github org lookup failed", http.StatusBadGateway)
		return
	}
	if role != adminOrgRoleAdmin {
		// The 403 page. Rendered receiver-side: the
		// non-admin path never touches the admin UI.
		h.logger.Warn("admin callback: not a platform admin", "org", adminOrg, "github_user", user.Login, "github_user_id", user.ID, "org_role", role)
		writeNotPlatformAdminPage(w)
		return
	}
	// The sub is the GitHub user id — the same identity
	// SessionClaims.Subject carries on the tenant side.
	token, err := h.cfg.AdminSessions.MintAdminSession(strconv.FormatInt(user.ID, 10))
	if err != nil {
		h.logger.Error("admin callback: mint admin session", "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	setAdminSessionCookie(w, token)
	// The flow cookies are single-use; drop them so a
	// replayed callback URL cannot pass the checks twice.
	// The return cookie (set by AdminLogin — GitHub never
	// echoes the param) is consumed here for the landing
	// target and cleared with the rest.
	returnPath := safeReturnPath(adminFlowCookieValue(r, adminReturnCookieName))
	clearAdminFlowCookie(w, adminStateCookieName)
	clearAdminFlowCookie(w, adminReturnCookieName)
	h.logger.Info("admin login", "github_user", user.Login, "github_user_id", user.ID, "org", adminOrg)
	http.Redirect(w, r, h.adminLandingPath(r, returnPath), http.StatusFound)
}

// AdminLogout is POST /auth/admin/logout. Mirrors Logout
// (BOOP-24) against the admin cookie: revoke the jti,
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

// errAdminSSOUnconfigured is the one reason the admin login
// routes 503. The admin flow runs on the BoopPr GitHub App's
// OAuth surface (BOOP-87), so "configured" means the App's
// client id and secret are present alongside the admin
// session signer. Unset is a request-time 503, not a boot
// failure — the receiver must ship (webhooks keep flowing)
// while the admin surface is still unconfigured.
var errAdminSSOUnconfigured = errors.New("auth: BOOP_ADMIN_SESSION_JWT_SECRET / BOOP_PLATFORM_OAUTH_CLIENT_ID / BOOP_PLATFORM_OAUTH_CLIENT_SECRET are unset")

// adminGitHubConfigured reports whether the admin flow can
// run. The session signer is required (it mints the
// cookie); the GitHub client id + secret are required (they
// are what BOOP-87 replaced the OIDC coordinates with).
func (h *Handler) adminGitHubConfigured() bool {
	return h.cfg.AdminSessions != nil &&
		h.cfg.AdminGitHubClientID != "" &&
		h.cfg.AdminGitHubClientSecret != ""
}

// adminRedirectURI computes the OAuth redirect_uri for the
// admin callback. Two independent choices are baked in here,
// and both are load-bearing.
//
// The ORIGIN comes from BOOP_ADMIN_UI_URL, never from
// PublicBaseURL: the admin console runs on admin.booppr.com
// while PUBLIC_API_URL is the tenant origin app.booppr.com.
// The admin console proxies /auth/* to this receiver
// same-origin, so the UI origin IS the host GitHub calls
// back on.
//
// The PATH is /auth/admin/callback — the route main.go
// registers for AdminCallback. It must not be the tenant
// flow's /auth/callback: GitHub returns to the exact
// redirect_uri it was given, so naming the tenant path would
// deliver the admin callback to Callback, which reads
// boop_oauth_state — a cookie this flow never sets — and
// answers 400 "invalid state". Every admin sign-in would
// fail on its last step. The two flows share a receiver and a
// GitHub App, so they share nothing else.
//
// The registered callback URL is therefore
// https://admin.booppr.com/auth/admin/callback (BOOP-85).
func (h *Handler) adminRedirectURI(r *http.Request) string {
	return requestOrigin(r, h.cfg.AdminUIURL) + AdminCallbackPath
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
// cookie it consumed, and the caller leaves the clearing to
// the success/failure paths.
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

// writeNotPlatformAdminPage renders a self-contained Obsidian Dark 403
// page when a signed-in user does not hold platform admin access.
func writeNotPlatformAdminPage(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusForbidden)
	page := `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not a platform admin — BoopPr</title>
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
  <div class="brand">BoopPr Admin</div>
  <h1>Not a platform admin</h1>
  <p>You signed in successfully, but your account does not have platform admin access. Ask a platform operator to grant access through GitHub organization ownership, then sign in again.</p>
  <a href="/login">Back to sign in</a>
</main>
</body>
</html>`
	_, _ = io.WriteString(w, page)
}
