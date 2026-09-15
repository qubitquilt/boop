package auth

import (
	"net/http"
)

// BOOP-250c: logout clears the boop_session cookie and
// revokes the JWT's jti in the in-memory revocation list
// (BOOP-250 SessionManager). A replayed cookie after logout
// fails Verify on the revocation check even while its exp
// is still in the future.
//
// POST-only: logout links that work via GET are a (low-
// severity) CSRF vector — a cross-site <img> or prefetch
// would log the user out. The tenant UI (BOOP-280) issues
// the POST; anything else gets 405.
func (h *Handler) Logout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "logout requires POST", http.StatusMethodNotAllowed)
		return
	}
	cookie, err := r.Cookie(SessionCookieName)
	if err == nil && cookie.Value != "" {
		// Best-effort: an expired or tampered cookie is
		// already unusable, so skipping its revocation
		// changes nothing. Only a verifiable token needs
		// its jti blacklisted.
		claims, err := h.cfg.Sessions.Verify(cookie.Value)
		if err != nil {
			h.logger.Debug("logout: cookie did not verify", "err", err)
		} else {
			exp := claims.ExpiresAt.Time
			h.cfg.Sessions.Revoke(claims.ID, exp)
			h.logger.Info("logout", "jti", claims.ID, "github_user_id", claims.Subject)
		}
	}
	h.cfg.Sessions.ClearCookie(w)
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("logged out"))
}
