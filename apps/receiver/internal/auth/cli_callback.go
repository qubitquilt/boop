// CLI login flow (BOOP-289).
//
// cli_callback.go owns the loopback OAuth leg the boop CLI
// uses: the browser never talks to the CLI directly — the
// receiver brokers the GitHub dance, mints a short-lived
// one-time exchange code, and 302s the browser to the CLI's
// loopback listener; the CLI then trades the code (plus its
// CSRF state) at POST /auth/tenant/<slug>/cli-callback for
// a session JWT in the JSON body (no Set-Cookie — the CLI
// is not a browser).
//
// The flow, end to end (plan D3):
//
//  1. CLI starts a listener on 127.0.0.1:<random port>,
//     opens
//     <api>/auth/tenant/<slug>/login?cli=1&client_id=boop-cli
//     &state=<cli-csrf>&port=<port>.
//  2. Login stashes {port, cli state, client id} in a
//     short-lived cookie next to the OAuth state nonce and
//     redirects to GitHub. Before redirecting it checks
//     client_id against tenants.allowed_cli_client_ids, so
//     a revoked CLI fails fast (403) instead of after the
//     GitHub round trip.
//  3. Callback finishes the normal GitHub exchange +
//     membership check (same code path as the browser
//     flow), then — CLI mode — mints a one-time exchange
//     code bound to {slug, user, role, cli state, client
//     id} and 302s the browser to
//     http://127.0.0.1:<port>/callback?code=..&state=..
//  4. The CLI verifies `state` matches what it sent, then
//     POSTs {code, state} to cli-callback. The receiver
//     validates the code (exists, unexpired, single-use,
//     state matches, tenant still allows the client id)
//     and answers {session_jwt, tenant_id, role,
//     expires_at}.
//
// The exchange-code store is in-process memory with a 2
// minute TTL — the receiver is single-replica (same blast
// radius as the session revocation list) and the code is
// useless past the browser hop it was minted for.

package auth

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// cliFlowCookie carries the loopback context (port, CLI
// state, client id) from Login to Callback the same way
// boop_oauth_state carries the CSRF nonce.
const cliFlowCookieName = "boop_cli_flow"

// cliCodeTTL bounds the browser hop: GitHub redirects back
// within seconds; two minutes is generous slack for a slow
// human finishing a 2FA prompt.
const cliCodeTTL = 2 * time.Minute

// cliExchangeCode is one pending loopback hand-off.
type cliExchangeCode struct {
	Code      string
	TenantID  string
	UserID    int64
	Role      store.Role
	ClientID  string
	CliState  string
	ExpiresAt time.Time
}

// cliFlowStore is the in-memory single-use code store.
type cliFlowStore struct {
	mu    sync.Mutex
	codes map[string]cliExchangeCode
}

func newCLIFlowStore() *cliFlowStore {
	return &cliFlowStore{codes: make(map[string]cliExchangeCode)}
}

// put stores a code, pruning expired entries first so the
// map cannot grow without bound under repeated logins.
func (s *cliFlowStore) put(code cliExchangeCode) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for k, v := range s.codes {
		if now.After(v.ExpiresAt) {
			delete(s.codes, k)
		}
	}
	s.codes[code.Code] = code
}

// take removes and returns the code, or ErrUnknownCLICode.
// Single-use: the entry is deleted before the caller
// decides what to do with it, so a replay of the same code
// misses even if the first exchange failed mid-response.
func (s *cliFlowStore) take(code string) (cliExchangeCode, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.codes[code]
	if !ok {
		return cliExchangeCode{}, ErrUnknownCLICode
	}
	delete(s.codes, code)
	if time.Now().After(entry.ExpiresAt) {
		return cliExchangeCode{}, ErrUnknownCLICode
	}
	return entry, nil
}

// ErrUnknownCLICode covers "never existed, already used,
// or expired" — one error for all three so a replay probe
// cannot distinguish them.
var ErrUnknownCLICode = errors.New("auth: unknown cli exchange code")

// tenantAllowsCLIClient reports whether the allow-list
// contains clientID. Constant-time per entry (public ids,
// but the compare is free).
func tenantAllowsCLIClient(tenant store.Tenant, clientID string) bool {
	if clientID == "" {
		return false
	}
	for _, id := range tenant.AllowedCLIClientIDs {
		if subtle.ConstantTimeCompare([]byte(id), []byte(clientID)) == 1 {
			return true
		}
	}
	return false
}

// setCLIFlowCookie stashes the loopback context for the
// callback hop. Same guard set as the OAuth state cookie.
func setCLIFlowCookie(w http.ResponseWriter, clientID, cliState string, port int) {
	v := url.Values{"client_id": {clientID}, "state": {cliState}, "port": {strconv.Itoa(port)}}
	http.SetCookie(w, &http.Cookie{
		Name:     cliFlowCookieName,
		Value:    v.Encode(),
		Path:     "/auth/",
		MaxAge:   int(oauthStateTTL.Seconds()),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
}

// readCLIFlowCookie parses the cookie back out. Missing or
// malformed → nil (browser flow).
func readCLIFlowCookie(r *http.Request) (clientID, cliState string, port int, ok bool) {
	c, err := r.Cookie(cliFlowCookieName)
	if err != nil || c.Value == "" {
		return "", "", 0, false
	}
	v, err := url.ParseQuery(c.Value)
	if err != nil {
		return "", "", 0, false
	}
	clientID = v.Get("client_id")
	cliState = v.Get("state")
	port, err = strconv.Atoi(v.Get("port"))
	if err != nil || port < 1 || port > 65535 || clientID == "" || cliState == "" {
		return "", "", 0, false
	}
	return clientID, cliState, port, true
}

func clearCLIFlowCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     cliFlowCookieName,
		Value:    "",
		Path:     "/auth/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
}

// CLICallback serves POST /auth/tenant/{slug}/cli-callback
// (BOOP-289d). Body: {code, state}. Response:
// {session_jwt, tenant_id, role, expires_at}. The handler
// re-checks the tenant's allow-list at exchange time so a
// revoked client cannot ride a code minted before the
// revoke landed.
func (h *Handler) CLICallback(w http.ResponseWriter, r *http.Request) {
	if h.cfg.Store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	slug := r.PathValue("slug")
	var req struct {
		Code  string `json:"code"`
		State string `json:"state"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	if req.Code == "" || req.State == "" {
		http.Error(w, "code and state are required", http.StatusBadRequest)
		return
	}
	entry, err := h.cliCodes.take(req.Code)
	if err != nil {
		http.Error(w, "unknown or expired code", http.StatusBadRequest)
		return
	}
	// The code is bound to the slug, the CLI's CSRF state,
	// and the client id it presented at login time.
	if entry.TenantID != slug {
		http.Error(w, "unknown or expired code", http.StatusBadRequest)
		return
	}
	if subtle.ConstantTimeCompare([]byte(entry.CliState), []byte(req.State)) != 1 {
		h.logger.Warn("cli-callback state mismatch", "slug", slug)
		http.Error(w, "state mismatch", http.StatusBadRequest)
		return
	}
	tenant, err := h.cfg.Store.GetTenant(r.Context(), slug)
	if err != nil {
		h.logger.Error("cli-callback tenant read", "slug", slug, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if !tenantAllowsCLIClient(tenant, entry.ClientID) {
		h.logger.Warn("cli-callback client not allowed", "slug", slug, "client_id", entry.ClientID)
		http.Error(w, "cli client not allowed for this tenant", http.StatusForbidden)
		return
	}
	token, err := h.cfg.Sessions.Mint(slug, entry.UserID, entry.Role)
	if err != nil {
		h.logger.Error("cli-callback mint", "slug", slug, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	expiresAt := h.cfg.Sessions.Now().Add(SessionJWTTTL)
	h.logger.Info("cli login", "slug", slug, "github_user_id", entry.UserID, "role", string(entry.Role))
	writeJSON(w, http.StatusOK, map[string]any{
		"session_jwt": token,
		"tenant_id":   slug,
		"role":        string(entry.Role),
		"expires_at":  expiresAt.Format(time.RFC3339),
	})
}

// currentSessionToken reads the raw boop_session cookie
// value back out of the request. RefreshIfDue returns the
// re-signed token only when it refreshed; when it did not,
// the usable JWT is the one the caller sent.
func currentSessionToken(r *http.Request) string {
	if c, err := r.Cookie(SessionCookieName); err == nil {
		return c.Value
	}
	return ""
}

// writeJSON is the CLI-flow response helper — the CLI
// parses these bodies with the same generated types the
// web UIs use.
func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// startCLIExchange mints the one-time code at callback time
// and returns the loopback redirect target. Split from
// Callback so the browser-flow handler stays linear.
func (h *Handler) startCLIExchange(slug string, userID int64, role store.Role, clientID, cliState string, port int) (string, error) {
	code, err := randomHex(32)
	if err != nil {
		return "", fmt.Errorf("mint cli exchange code: %w", err)
	}
	h.cliCodes.put(cliExchangeCode{
		Code:      code,
		TenantID:  slug,
		UserID:    userID,
		Role:      role,
		ClientID:  clientID,
		CliState:  cliState,
		ExpiresAt: time.Now().Add(cliCodeTTL),
	})
	q := url.Values{"code": {code}, "state": {cliState}}
	return fmt.Sprintf("http://127.0.0.1:%d/callback?%s", port, q.Encode()), nil
}

// Refresh serves POST /auth/tenant/{slug}/refresh
// (BOOP-289j): the CLI's auto-refresh when the session JWT
// is at (or past) the refresh-on-use window. Session-cookie
// gated — the same middleware the /api/me surface uses —
// and answers the fresh JWT in the body so a CLI (no cookie
// jar) can pick it up; the Set-Cookie rides along for
// browser callers and is harmless to the CLI.
//
// The slug in the path must match the session's tenant
// claim: a session minted for tenant A cannot refresh
// against tenant B's endpoint.
func (h *Handler) Refresh(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	claims, ok := ClaimsFromContext(r.Context())
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if len(claims.Tenants) == 0 || claims.Tenants[0].ID != slug {
		http.Error(w, "session tenant mismatch", http.StatusForbidden)
		return
	}
	fresh, refreshed, err := h.cfg.Sessions.RefreshIfDue(claims)
	if err != nil {
		h.logger.Error("refresh mint", "slug", slug, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if !refreshed {
		// Inside the comfortable window: hand back the
		// token the caller already holds so the CLI's
		// contract ("the response carries a usable JWT")
		// never breaks.
		fresh = currentSessionToken(r)
	} else {
		h.cfg.Sessions.SetCookie(w, fresh)
	}
	expiresAt := h.cfg.Sessions.Now().Add(SessionJWTTTL)
	writeJSON(w, http.StatusOK, map[string]any{
		"session_jwt": fresh,
		"tenant_id":   slug,
		"role":        claims.Tenants[0].Role,
		"expires_at":  expiresAt.Format(time.RFC3339),
		"refreshed":   refreshed,
	})
}

// parseCLILoginQuery validates the ?cli=1 query set on the
// login URL. Returns ok=false when this is a browser login
// (no cli param) and an error for a malformed CLI request
// so the caller can 400 before touching GitHub.
func parseCLILoginQuery(q url.Values) (clientID, cliState string, port int, isCLI bool, err error) {
	if q.Get("cli") == "" {
		return "", "", 0, false, nil
	}
	clientID = q.Get("client_id")
	cliState = q.Get("state")
	port, err = strconv.Atoi(q.Get("port"))
	if err != nil || port < 1 || port > 65535 {
		return "", "", 0, true, fmt.Errorf("invalid port")
	}
	if clientID == "" || cliState == "" {
		return "", "", 0, true, fmt.Errorf("client_id and state are required for cli logins")
	}
	// The state must survive the round trip through the
	// browser's address bar un-mangled; keep the charset
	// boring so URLs stay printable.
	if strings.ContainsAny(cliState, " \t\n") {
		return "", "", 0, true, fmt.Errorf("invalid state charset")
	}
	return clientID, cliState, port, true, nil
}
