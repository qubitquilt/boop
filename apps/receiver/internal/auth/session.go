// Package auth is the receiver's dashboard identity layer
// (BOOP-250). It owns four surfaces:
//
//   - the GitHub OAuth user flow (oauth.go): a tenant member
//     signs in via the per-tenant App's client_id and lands
//     back on the static /auth/callback with an access token
//     the receiver exchanges for a user profile (the same
//     flow also backs platform-admin sign-in, admin.go);
//   - the session JWT (session.go): a 24-hour HS256 token
//     signed with BOOP_SESSION_JWT_SECRET, minted by this
//     package and by the BOOP-241 install handler (the
//     webhook package delegates to SessionManager.Mint so
//     the two wire shapes stay byte-identical);
//   - logout + the in-memory jti revocation list
//     (logout.go): a logged-out token cannot be replayed
//     even before its exp passes;
//   - the RequireSession middleware (middleware.go): the
//     gate the tenant + admin API surfaces (BOOP-251 and
//     later) wrap their handlers in.
//
// The JWT secret is deliberately separate from
// BOOP_JOB_TOKEN_SECRET (BOOP-213): rotating the session
// secret must not invalidate runner auth and vice versa.
package auth

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// meTenantsQueryTimeout bounds the live-membership lookup
// behind /api/me/tenants (BOOP-328). The endpoint is the
// switcher's per-page-load fetch; a stalled SQLite read
// should not hold the sidebar's request open past ~10s.
const meTenantsQueryTimeout = 10 * time.Second

// SessionCookieName is the cookie the session JWT travels
// in. The install flow (BOOP-241) hands the JWT to the
// browser via the X-Boop-Session-Setup header and the
// onboarding page stores it under this same name, so the
// middleware sees one cookie regardless of which flow
// produced it.
const SessionCookieName = "boop_session"

// SessionJWTTTL is the lifetime of every session JWT. 24
// hours matches the BOOP-241 install header contract and
// the BOOP-250b ticket; refresh-on-use (BOOP-250e) keeps an
// active browser rolling the expiry forward without a
// second OAuth round trip.
const SessionJWTTTL = 24 * time.Hour

// RefreshThreshold is the remaining-lifetime cutoff for the
// refresh-on-use pass (BOOP-250e): a verified token with
// less than 6 hours left is re-signed with a fresh jti and
// re-set as the same cookie. The old token is not revoked —
// it simply expires on schedule — so a response lost between
// refresh and delivery never locks the user out.
const RefreshThreshold = 6 * time.Hour

// SessionTenantClaim is the per-tenant entry inside the
// session JWT. The dashboard's RBAC middleware (BOOP-251)
// reads `role` and gates /api/tenants/<id>/* calls
// accordingly. The shape matches the claim the BOOP-241
// install handler has minted since it landed, so a JWT from
// either flow verifies identically.
type SessionTenantClaim struct {
	ID   string `json:"id"`
	Role string `json:"role"`
}

// SessionClaims is the BOOP-241 / BOOP-250 session JWT
// shape: `{sub: github_user_id, tenants: [{id, role}], exp,
// iat, jti}` plus the BOOP-251d `platform_admin` flag. The
// fields are minimal — the dashboard reads sub, tenants,
// exp, iat, and jti; everything else is noise. /api/me
// marshals this struct directly, so the JSON field names
// below are the wire contract.
type SessionClaims struct {
	Tenants []SessionTenantClaim `json:"tenants"`
	// PlatformAdmin gates the /api/admin/* surface
	// (RequirePlatformAdmin, BOOP-251d). It is stamped at
	// sign time from the receiver's
	// BOOP_PLATFORM_ADMIN_IDS config — never taken from
	// the incoming token — so removing a user id from the
	// env var strips the claim on the next mint or
	// refresh without waiting for expiry. Absent (false)
	// for everyone not on the list; omitempty keeps it
	// out of the wire shape for the common case.
	PlatformAdmin bool `json:"platform_admin,omitempty"`
	jwt.RegisteredClaims
}

// SessionManager mints and verifies session JWTs and owns
// the in-process revocation list (BOOP-250c). One manager
// instance must be shared by every consumer — the webhook
// install handler, the OAuth callback, the logout handler,
// and the RequireSession middleware all receive the same
// pointer from main.go — because the revocation list is
// per-instance memory. The receiver runs as a single
// replica, so per-process is the whole deployment; a
// multi-replica rollout needs the revocation list to move
// somewhere shared first (tracked in the BOOP-302
// multi-cluster ticket's blast radius).
type SessionManager struct {
	secret []byte

	// revoked maps a jti to the expiry of the token that
	// carried it. Only logged-out tokens land here (mint
	// does not pre-populate), so the map stays small: one
	// entry per logout, pruned lazily on insert. Verify
	// does an O(1) lookup per request.
	mu      sync.Mutex
	revoked map[string]time.Time

	// platformAdmins is the BOOP-251d set of GitHub user
	// ids that receive the platform_admin claim on every
	// mint / refresh. Guarded by mu; written once at boot
	// by SetPlatformAdminIDs and read on every Sign.
	platformAdmins map[int64]bool

	// now is the clock; tests swap it to walk expiry
	// timelines without sleeping.
	now func() time.Time
}

// NewSessionManager builds a manager over the given HS256
// secret. An empty secret is an error — the receiver
// refuses to boot without BOOP_SESSION_JWT_SECRET (main.go
// exits on this) and every mint call re-checks, so a
// misconfigured cluster cannot silently ship un-signed or
// empty-key tokens.
func NewSessionManager(secret string) (*SessionManager, error) {
	if secret == "" {
		return nil, errors.New("auth: session manager: BOOP_SESSION_JWT_SECRET is unset")
	}
	return &SessionManager{
		secret:         []byte(secret),
		revoked:        make(map[string]time.Time),
		platformAdmins: make(map[int64]bool),
		now:            time.Now,
	}, nil
}

// SetPlatformAdminIDs installs the BOOP-251d platform-admin
// allow list (BOOP_PLATFORM_ADMIN_IDS, parsed by main.go).
// Every mint and refresh re-derives the platform_admin
// claim from this set, so a user removed from the env var
// loses the claim at their next token refresh rather than
// holding it until expiry. Passing an empty list clears it.
func (m *SessionManager) SetPlatformAdminIDs(ids []int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.platformAdmins = make(map[int64]bool, len(ids))
	for _, id := range ids {
		if id != 0 {
			m.platformAdmins[id] = true
		}
	}
}

// isPlatformAdmin reports whether the user id is on the
// platform-admin allow list.
func (m *SessionManager) isPlatformAdmin(userID int64) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.platformAdmins[userID]
}

// SetNow replaces the clock. Test-only.
func (m *SessionManager) SetNow(f func() time.Time) { m.now = f }

// Now exposes the manager's clock so mint-site code (the
// CLI flow's expires_at, BOOP-289) derives the expiry from
// the same source the signature used. Tests that swap the
// clock via SetNow get consistent values here too.
func (m *SessionManager) Now() time.Time { return m.now() }

// Mint issues a 24h HS256 JWT for the given tenant + user
// pair with the given membership role. The install handler
// (BOOP-241) and the OAuth callback (BOOP-250) both mint
// through here, which is what keeps their wire shapes
// byte-identical — the dashboard's middleware has one claim
// shape to parse, not two.
func (m *SessionManager) Mint(tenantID string, userID int64, role store.Role) (string, error) {
	if tenantID == "" {
		return "", errors.New("auth: mint session jwt: empty tenant_id")
	}
	if userID == 0 {
		return "", errors.New("auth: mint session jwt: zero user_id")
	}
	claims := SessionClaims{
		Tenants: []SessionTenantClaim{{ID: tenantID, Role: string(role)}},
	}
	claims.Subject = strconv.FormatInt(userID, 10)
	return m.Sign(&claims)
}

// Sign stamps iat / exp / jti onto the claims and returns
// the signed token. Refresh-on-use reuses this path so a
// refreshed token is indistinguishable from a freshly
// minted one (fresh jti, fresh 24h window, same tenants
// list). The platform_admin claim is recomputed from the
// configured allow list on every sign — the incoming
// claims' flag is never trusted, so demotion propagates at
// refresh time.
func (m *SessionManager) Sign(claims *SessionClaims) (string, error) {
	return m.sign(claims, true)
}

// MintAdminSession issues a 24h HS256 JWT for the admin SSO
// flow (BOOP-279a). The caller sub is the IdP's subject —
// rarely a GitHub user id — so the platform_admin claim is
// stamped unconditionally instead of recomputed from the
// BOOP_PLATFORM_ADMIN_IDS allow list: the mint only happens
// after the callback has matched a platform_admins row, and
// the recomputation would strip the claim for every
// non-numeric subject. The token travels in the distinct
// boop_admin_session cookie (SetAdminCookie), signed with
// BOOP_ADMIN_SESSION_JWT_SECRET — a separate manager
// instance from the tenant one, so the two secrets and the
// two revocation lists never mix.
func (m *SessionManager) MintAdminSession(sub string) (string, error) {
	if sub == "" {
		return "", errors.New("auth: mint admin session jwt: empty subject")
	}
	claims := SessionClaims{PlatformAdmin: true}
	claims.Subject = sub
	return m.sign(&claims, false)
}

// sign is the shared token builder. stampFromAllowList is
// the tenant-session behaviour (recompute platform_admin
// from the env allow list); the admin mint passes false to
// keep the claim the caller set. Kept unexported so the two
// call shapes stay explicit at every use site.
func (m *SessionManager) sign(claims *SessionClaims, stampFromAllowList bool) (string, error) {
	if m == nil || len(m.secret) == 0 {
		return "", errors.New("auth: sign session jwt: BOOP_SESSION_JWT_SECRET is unset")
	}
	jti, err := randomHex(16)
	if err != nil {
		return "", fmt.Errorf("auth: sign session jwt: jti: %w", err)
	}
	now := m.now().UTC()
	claims.IssuedAt = jwt.NewNumericDate(now)
	claims.ExpiresAt = jwt.NewNumericDate(now.Add(SessionJWTTTL))
	claims.ID = jti
	if stampFromAllowList {
		if uid, err := strconv.ParseInt(claims.Subject, 10, 64); err == nil {
			claims.PlatformAdmin = m.isPlatformAdmin(uid)
		} else {
			claims.PlatformAdmin = false
		}
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, *claims)
	signed, err := tok.SignedString(m.secret)
	if err != nil {
		return "", fmt.Errorf("auth: sign session jwt: sign: %w", err)
	}
	return signed, nil
}

// Verify parses and validates a session JWT: HS256 only
// (an alg-swap header is rejected before the keyfunc runs),
// exp required and checked by the library, and the jti
// must not appear in the revocation list. Returns the
// claims on success.
func (m *SessionManager) Verify(token string) (SessionClaims, error) {
	var claims SessionClaims
	if m == nil || len(m.secret) == 0 {
		return claims, errors.New("auth: verify session jwt: BOOP_SESSION_JWT_SECRET is unset")
	}
	parsed, err := jwt.ParseWithClaims(token, &claims, func(*jwt.Token) (any, error) {
		return m.secret, nil
	}, jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired())
	if err != nil {
		return SessionClaims{}, fmt.Errorf("auth: verify session jwt: %w", err)
	}
	verified, ok := parsed.Claims.(*SessionClaims)
	if !ok || !parsed.Valid {
		return SessionClaims{}, errors.New("auth: verify session jwt: invalid claims")
	}
	if m.isRevoked(verified.ID) {
		return SessionClaims{}, errors.New("auth: verify session jwt: token revoked")
	}
	return *verified, nil
}

// Revoke records a jti in the revocation list until exp.
// The entry outlives the in-memory list only as long as the
// token could still verify (its expiry); after that it is
// dead weight and the lazy prune on the next Revoke drops
// it. No persistent store: the receiver is one replica and
// a restart clears the list, but a restart also rotates
// nothing — the tokens themselves still verify. That is
// acceptable for BOOP-250 because logout-then-replay within
// the same process lifetime is the threat the list exists
// for; cross-restart replay of a logged-out token is the
// documented limitation.
func (m *SessionManager) Revoke(jti string, exp time.Time) {
	if jti == "" {
		return
	}
	if exp.IsZero() {
		exp = m.now().Add(SessionJWTTTL)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	for k, v := range m.revoked {
		if !v.After(now) {
			delete(m.revoked, k)
		}
	}
	m.revoked[jti] = exp
}

// isRevoked reports whether the jti is on the revocation
// list and not yet past its recorded expiry.
func (m *SessionManager) isRevoked(jti string) bool {
	if jti == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	exp, ok := m.revoked[jti]
	if !ok {
		return false
	}
	if !exp.After(m.now()) {
		// Expired entry: prune inline so the map
		// self-cleans even when no logout lands.
		delete(m.revoked, jti)
		return false
	}
	return true
}

// RefreshIfDue implements the refresh-on-use pass
// (BOOP-250e): tokens with less than RefreshThreshold of
// life left are re-signed with a fresh jti and a fresh 24h
// window. Returns the new token and refreshed=true, or
// refreshed=false when the token is still comfortably
// inside its window. The caller re-sets the same cookie;
// the old jti is intentionally left un-revoked so a lost
// response cannot strand the user mid-session.
func (m *SessionManager) RefreshIfDue(claims SessionClaims) (string, bool, error) {
	if claims.ExpiresAt == nil {
		return "", false, errors.New("auth: refresh: claims have no expiry")
	}
	if claims.ExpiresAt.Time.Sub(m.now()) >= RefreshThreshold {
		return "", false, nil
	}
	fresh := claims
	tok, err := m.Sign(&fresh)
	if err != nil {
		return "", false, err
	}
	return tok, true, nil
}

// SetCookie writes the session JWT as the boop_session
// cookie: HttpOnly (no script access), Secure (HTTPS-only
// wire), SameSite=Strict (no cross-site carry), Path=/ (the
// whole dashboard reads it), 24h MaxAge matching the JWT.
func (m *SessionManager) SetCookie(w http.ResponseWriter, token string) {
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookieName,
		Value:    token,
		Path:     "/",
		MaxAge:   int(SessionJWTTTL.Seconds()),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
}

// ClearCookie expires the boop_session cookie. MaxAge<1
// tells the browser to drop it immediately; the value is
// overwritten for good measure so a stale token never sits
// in cookie storage.
func (m *SessionManager) ClearCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
}

// Me is the GET /api/me handler (BOOP-250 exit criterion;
// BOOP-251c keeps it tenant-filter-free): behind
// RequireSession it returns the verified JWT claims so the
// dashboard can render identity + tenants without a second
// lookup. The body is the SessionClaims struct serialized,
// which is the same claim shape the JWT carries. A user
// with no tenant claims gets a 200 with an empty tenants
// array (not null) — the web UI iterates the field.
func (h *Handler) Me(w http.ResponseWriter, r *http.Request) {
	claims, ok := ClaimsFromContext(r.Context())
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if claims.Tenants == nil {
		claims.Tenants = []SessionTenantClaim{}
	}
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(claims); err != nil {
		h.logger.Error("encode /api/me", "err", err)
	}
}

// MeTenants is the GET /api/me/tenants handler
// (BOOP-274h; BOOP-328 shifts it to live memberships).
// Behind RequireSession it answers "tenants the caller
// belongs to" from the store, not from the JWT's mint-time
// tenants[] claim: the claim carries exactly one entry (the
// tenant whose OAuth flow or install produced the token)
// until refresh-on-use rewrites it, so a TenantSwitcher
// built on the claim can never see the caller's other
// tenants — the same staleness the authorization layer
// (RequireTenantRole) deliberately distrusts one layer
// down. The handler projects store.ListMemberships onto
// the same lightweight `{id, role}` shape the switcher
// consumes; the 60s user-keyed cache (BOOP-328 sub-item 2)
// keeps the per-page-load fetch cheap.
//
// /api/me is unchanged — it stays the verified-claims echo.
// A user with no memberships gets a 200 with an empty
// array (not null) — the switcher renders the no-tenant
// empty state.
func (h *Handler) MeTenants(w http.ResponseWriter, r *http.Request) {
	claims, ok := ClaimsFromContext(r.Context())
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if h.requireStoreForMeTenants(w) {
		userID, err := strconv.ParseInt(claims.Subject, 10, 64)
		if err != nil || userID == 0 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), meTenantsQueryTimeout)
		defer cancel()
		tenants, err := h.meTenantClaims(ctx, userID)
		if err != nil {
			h.logger.Error("resolve /api/me/tenants memberships", "user", userID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		if tenants == nil {
			tenants = []SessionTenantClaim{}
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(map[string]any{
			"tenants": tenants,
		}); err != nil {
			h.logger.Error("encode /api/me/tenants", "err", err)
		}
	}
}

// requireStoreForMeTenants is MeTenants' data-layer check.
// A nil store (the legal boot mode) keeps the endpoint
// honest with a 503 rather than answering from the
// mint-time claim BOOP-328 just retired.
func (h *Handler) requireStoreForMeTenants(w http.ResponseWriter) bool {
	if h.cfg.Store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return false
	}
	return true
}

// randomHex returns a random n-byte hex string (2n chars).
// Used for the per-token jti and the OAuth CSRF nonce.
func randomHex(n int) (string, error) {
	if n <= 0 {
		return "", errors.New("auth: randomHex: non-positive length")
	}
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
