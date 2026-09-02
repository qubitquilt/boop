package auth

import (
	"context"
	"net/http"
)

// BOOP-250d: the RequireSession middleware. Reads the
// boop_session cookie, verifies the JWT (signature, exp,
// revocation list), runs the BOOP-250e refresh-on-use pass,
// and attaches the claims to the request context. Handlers
// reach the claims via auth.ClaimsFromContext(r.Context()).
//
// The middleware is the gate for the tenant + admin API
// surfaces (BOOP-251 adds the per-tenant RBAC layer on
// top). An unauthenticated or invalid request gets 401 —
// mapping that to a redirect to /auth/tenant/<slug>/login
// is the web tenant UI's job (BOOP-280), since the
// middleware itself is slug-agnostic (it also guards
// admin + /api/me routes that have no slug).

// claimsContextKey is the unexported context key the
// claims travel under. Unexported so only this package can
// write claims into a context.
type claimsContextKey struct{}

// withClaims attaches verified claims to ctx.
func withClaims(ctx context.Context, claims SessionClaims) context.Context {
	return context.WithValue(ctx, claimsContextKey{}, claims)
}

// ClaimsFromContext returns the verified session claims a
// RequireSession-wrapped handler put on the request
// context. ok=false means the handler ran without the
// middleware — a wiring bug, and callers should treat it as
// unauthorized rather than assume identity.
func ClaimsFromContext(ctx context.Context) (SessionClaims, bool) {
	claims, ok := ctx.Value(claimsContextKey{}).(SessionClaims)
	return claims, ok
}

// RequireSession wraps next with the session check. On
// success the handler sees the claims in its context; the
// response may also carry a refreshed boop_session cookie
// when the incoming token was inside the refresh window
// (BOOP-250e).
func (h *Handler) RequireSession(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie(SessionCookieName)
		if err != nil || cookie.Value == "" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		claims, err := h.cfg.Sessions.Verify(cookie.Value)
		if err != nil {
			h.logger.Debug("session verify failed", "err", err)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		// BOOP-250e: refresh-on-use. A token inside the
		// 6-hour window is re-signed with a fresh jti and
		// re-set as the same cookie, so an active browser
		// rolls its 24h expiry forward without a second
		// OAuth round trip. The old jti is not revoked —
		// a lost refresh response must not log the user
		// out.
		if tok, refreshed, err := h.cfg.Sessions.RefreshIfDue(claims); err == nil && refreshed {
			h.cfg.Sessions.SetCookie(w, tok)
		}
		next(w, r.WithContext(withClaims(r.Context(), claims)))
	}
}
