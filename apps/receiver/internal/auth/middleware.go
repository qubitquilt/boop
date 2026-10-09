package auth

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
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

// surfaceContextKey is the unexported context key recording
// WHICH cookie the verified claims came from. Separate from
// the claims themselves because the claims cannot carry it:
// both surfaces mint a GitHub user id as the subject
// (BOOP-337), so the subject's shape says nothing about the
// surface. Audit attribution needs the real answer.
type surfaceContextKey struct{}

// withClaims attaches verified claims to ctx, along with the
// surface the session was verified on.
func withClaims(ctx context.Context, claims SessionClaims, adminSurface bool) context.Context {
	ctx = context.WithValue(ctx, claimsContextKey{}, claims)
	return context.WithValue(ctx, surfaceContextKey{}, adminSurface)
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

// AdminSurfaceFromContext reports whether the verified claims
// on ctx came from the boop_admin_session cookie rather than
// the tenant boop_session cookie. The two surfaces share the
// subject shape (the GitHub user id) but authorize
// independently, and the audit log keeps them apart by
// actor prefix. Absent context value (a handler wired without
// RequireSession) reads as the tenant surface.
func AdminSurfaceFromContext(ctx context.Context) bool {
	admin, _ := ctx.Value(surfaceContextKey{}).(bool)
	return admin
}

// RequireSession wraps next with the session check. On
// success the handler sees the claims in its context; the
// response may also carry a refreshed boop_session cookie
// when the incoming token was inside the refresh window
// (BOOP-250e).
//
// BOOP-279a fallback: when the tenant cookie is absent or
// fails to verify, the middleware tries the admin session
// cookie (boop_admin_session, BOOP_ADMIN_SESSION_JWT_SECRET)
// and admits the caller when it verifies with the
// platform_admin claim. This is what lets the admin UI's
// same-origin-proxied /api/admin/* calls authenticate with
// the SSO mint alone — the two UIs never collide (distinct
// cookie + secret), and a tenant session never gains admin
// access this way (the admin cookie's claims carry no
// tenants). Admin tokens do not refresh-on-use: the mint
// stamps the claim unconditionally (MintAdminSession), and
// running the tenant refresh path here would re-sign the
// admin token with the wrong secret under the wrong cookie
// name. 24h fixed window; expiry means a new SSO round
// trip.
func (h *Handler) RequireSession(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		claims, viaAdmin, ok := h.sessionFromCookies(w, r)
		if !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		// BOOP-250e: refresh-on-use (tenant sessions only —
		// see the admin-cookie note above). A token inside
		// the 6-hour window is re-signed with a fresh jti
		// and re-set as the same cookie, so an active
		// browser rolls its 24h expiry forward without a
		// second OAuth round trip. The old jti is not
		// revoked — a lost refresh response must not log
		// the user out.
		if !viaAdmin {
			if tok, refreshed, err := h.cfg.Sessions.RefreshIfDue(claims); err == nil && refreshed {
				h.cfg.Sessions.SetCookie(w, tok)
			}
		}
		next(w, r.WithContext(withClaims(r.Context(), claims, viaAdmin)))
	}
}

// sessionFromCookies resolves the request's identity: the
// tenant cookie first (the historic behaviour — a caller
// carrying both cookies acts as the tenant session), then
// the admin cookie as the BOOP-279a fallback. ok=false when
// neither cookie verifies; the caller answers 401.
func (h *Handler) sessionFromCookies(w http.ResponseWriter, r *http.Request) (SessionClaims, bool, bool) {
	if cookie, err := r.Cookie(SessionCookieName); err == nil && cookie.Value != "" {
		claims, err := h.cfg.Sessions.Verify(cookie.Value)
		if err != nil {
			h.logger.Debug("session verify failed", "err", err)
		} else {
			return claims, false, true
		}
	}
	if h.cfg.AdminSessions != nil {
		if cookie, err := r.Cookie(AdminSessionCookieName); err == nil && cookie.Value != "" {
			claims, err := h.cfg.AdminSessions.Verify(cookie.Value)
			if err != nil {
				h.logger.Debug("admin session verify failed", "err", err)
			} else if claims.PlatformAdmin {
				return claims, true, true
			} else {
				// A minted admin token always carries
				// the claim; a token without it is not
				// one of ours. Treat as absent.
				h.logger.Debug("admin session missing platform_admin claim", "subject", claims.Subject)
			}
		}
	}
	return SessionClaims{}, false, false
}

// rbacCacheTTL bounds how stale an RBAC decision may be
// (BOOP-251a). A revoked or demoted member keeps their
// access for at most this long; a promoted member waits at
// most this long for the upgrade. 60s is the ticket's
// number: short enough for same-day revocation, long
// enough that a browser page firing a dozen API calls
// costs one membership SELECT instead of a dozen.
const rbacCacheTTL = time.Minute

// rbacCacheMax caps the cache's memory. Sized for the
// tenant count × active users the receiver will plausibly
// see between restarts; an LRU eviction keeps a burst of
// one-off lookups (scanners, abuse) from growing the map.
const rbacCacheMax = 1024

// rbacKey is the cache identity: (user, tenant). The role
// for a pair can change (promotion, demotion), but the pair
// itself cannot — a user's membership row is keyed by the
// same pair.
type rbacKey struct {
	userID   int64
	tenantID string
}

// rbacEntry is one cached RBAC decision. role is ""
// when the store definitively had no membership row for
// the pair — that negative is cached exactly like a
// positive so a probing non-member costs one SELECT per
// TTL, not one per request.
type rbacEntry struct {
	role      store.Role
	expiresAt time.Time
}

// rbacCache is the BOOP-251a in-memory LRU over membership
// lookups. Front of the list is the most recently used
// entry; the back is evicted first once the map reaches
// rbacCacheMax. Expired entries are dropped lazily on read
// (a stale hit is treated as a miss) and on insert (the
// prune keeps the map bounded by distinct live keys, not
// by history).
type rbacCache struct {
	mu      sync.Mutex
	entries map[rbacKey]*listElement
	order   *listRoot // front = most recently used
	now     func() time.Time
}

// listElement is one LRU node: the key (so an eviction can
// delete its map entry), the cached decision, and the
// linked-list pointers.
type listElement struct {
	key   rbacKey
	entry rbacEntry
	prev  *listElement
	next  *listElement
}

type listRoot struct {
	head *listElement // most recently used
	tail *listElement // least recently used
}

func (l *listRoot) pushFront(e *listElement) {
	e.prev = nil
	e.next = l.head
	if l.head != nil {
		l.head.prev = e
	}
	l.head = e
	if l.tail == nil {
		l.tail = e
	}
}

func (l *listRoot) remove(e *listElement) {
	if e.prev != nil {
		e.prev.next = e.next
	} else {
		l.head = e.next
	}
	if e.next != nil {
		e.next.prev = e.prev
	} else {
		l.tail = e.prev
	}
	e.prev, e.next = nil, nil
}

func (l *listRoot) moveToFront(e *listElement) {
	if l.head == e {
		return
	}
	l.remove(e)
	l.pushFront(e)
}

func newRBACCache() *rbacCache {
	return &rbacCache{
		entries: make(map[rbacKey]*listElement, rbacCacheMax),
		order:   &listRoot{},
		now:     time.Now,
	}
}

// get returns the cached role for the key, or ok=false on a
// miss (absent or expired). A live hit refreshes the
// entry's LRU position; an expired hit is dropped.
func (c *rbacCache) get(key rbacKey) (store.Role, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	el, ok := c.entries[key]
	if !ok {
		return "", false
	}
	if !el.entry.expiresAt.After(c.now()) {
		c.order.remove(el)
		delete(c.entries, key)
		return "", false
	}
	c.order.moveToFront(el)
	return el.entry.role, true
}

// put records the role for the key. Expired entries are
// pruned before an insert so a map full of dead keys does
// not evict live ones; when the map still sits at capacity
// the LRU tail is evicted.
func (c *rbacCache) put(key rbacKey, role store.Role) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	if el, ok := c.entries[key]; ok {
		el.entry.role = role
		el.entry.expiresAt = now.Add(rbacCacheTTL)
		c.order.moveToFront(el)
		return
	}
	// Lazy prune: drop every expired entry. The map is
	// bounded by live keys, so this walk is amortized
	// cheap; running it only when the cache is full keeps
	// the hot path (hit) allocation-free.
	if len(c.entries) >= rbacCacheMax {
		for k, el := range c.entries {
			if !el.entry.expiresAt.After(now) {
				c.order.remove(el)
				delete(c.entries, k)
			}
		}
	}
	if len(c.entries) >= rbacCacheMax {
		// Still full: evict the least recently used.
		tail := c.order.tail
		if tail != nil {
			c.order.remove(tail)
			delete(c.entries, tail.key)
		}
	}
	el := &listElement{
		key: key,
		entry: rbacEntry{
			role:      role,
			expiresAt: now.Add(rbacCacheTTL),
		},
	}
	c.entries[key] = el
	c.order.pushFront(el)
}

// SetNow swaps the clock. Test-only.
func (c *rbacCache) SetNow(f func() time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = f
}

// roleRank orders the two RBAC roles. admin (2) outranks
// member (1); anything unknown ranks 0 and grants nothing.
// RequireTenantRole(RoleMember) therefore admits admins
// too, while RequireTenantRole(RoleAdmin) is admin-only —
// the BOOP-251b matrix ("member sees the tenant; only
// admin mutates it") is a floor check, not an equality
// check.
func roleRank(r store.Role) int {
	switch r {
	case store.RoleAdmin:
		return 2
	case store.RoleMember:
		return 1
	default:
		return 0
	}
}

// tenantRole resolves the caller's role in tenantID: the
// 60s LRU first (BOOP-251a), then the store. The store is
// the authority — the JWT's tenants claim is a mint-time
// snapshot and would keep a demoted or removed member
// authorised until expiry. ok=false means the role could
// not be determined (store failure); the caller must fail
// closed. A definitive "no membership" IS cached (role "")
// so a probing non-member costs one SELECT per TTL.
//
// A membership lookup that fails with anything other than
// ErrUnknownMembership is logged at Warn and NOT cached —
// a transient SQLite hiccup should not pin a wrong answer
// in the cache for a minute.
func (h *Handler) tenantRole(ctx context.Context, userID int64, tenantID string) (store.Role, bool, error) {
	key := rbacKey{userID: userID, tenantID: tenantID}
	if role, ok := h.rbac.get(key); ok {
		return role, true, nil
	}
	m, err := h.cfg.Store.GetMembership(ctx, tenantID, userID)
	if errors.Is(err, store.ErrUnknownMembership) {
		h.rbac.put(key, "")
		return "", true, nil
	}
	if err != nil {
		return "", false, err
	}
	h.rbac.put(key, m.Role)
	return m.Role, true, nil
}

// userTenantCacheTTL is the freshness bound for the
// /api/me/tenants membership list (BOOP-328). Same 60s
// number as rbacCacheTTL: short enough that a membership
// change reaches the TenantSwitcher within the minute,
// long enough that a page load firing the fetch on every
// navigation does not SELECT per hit.
const userTenantCacheTTL = time.Minute

// userTenantCacheMax caps the cache's memory, same shape
// and reasoning as rbacCacheMax: the burst of one-off
// user ids a scanner can generate must not grow the map.
const userTenantCacheMax = 1024

// userTenantEntry is one cached membership list. Empty
// lists are cached like the RBAC negative: no
// memberships anywhere is a definitive answer, not a
// "unknown".
type userTenantEntry struct {
	tenants   []SessionTenantClaim
	expiresAt time.Time
}

// userTenantCache is the BOOP-328 user-keyed cache. It is
// a deliberately simpler structure than the (user, tenant)
// LRU above: the value is the whole list for one user, so
// there is no per-pair distinguishability to preserve and
// a plain map with lazy expiry prune + LRU eviction at
// capacity is sufficient. The TTL is FIXED at 60s from the
// last put - unlike rbacCache, a get() does not refresh the
// entry (FU-2: the earlier comment promised a sliding TTL the
// code never delivered).
type userTenantCache struct {
	mu      sync.Mutex
	entries map[int64]userTenantEntry
	order   map[int64]struct{}
	orderL  []int64 // insertion order; eviction is FIFO
	// (hits do not refresh order). Bounded-memory eviction
	// is the requirement — hit-recency ordering would be
	// an optimization without a consumer.
	now func() time.Time
}

func newUserTenantCache() *userTenantCache {
	return &userTenantCache{
		entries: make(map[int64]userTenantEntry, userTenantCacheMax),
		order:   make(map[int64]struct{}, userTenantCacheMax),
		now:     time.Now,
	}
}

// get returns the cached tenant list for userID, or
// ok=false on a miss (absent or expired). An expired hit
// is dropped inline.
func (c *userTenantCache) get(userID int64) ([]SessionTenantClaim, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[userID]
	if !ok {
		return nil, false
	}
	if !e.expiresAt.After(c.now()) {
		delete(c.entries, userID)
		delete(c.order, userID)
		return nil, false
	}
	return e.tenants, true
}

// put records the list for userID. Expired entries are
// pruned (their order ids too) before an insert; when the
// cache is at capacity the order list is compacted before
// the FIFO-tail eviction runs, keeping orderL bounded by
// live entries (FU-4: the naive loop skipped dead ids
// forever).
func (c *userTenantCache) put(userID int64, tenants []SessionTenantClaim) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	if len(c.entries) >= userTenantCacheMax {
		// Lazy prune of expired entries; the order list is
		// rebuilt in the same pass so dead ids do not
		// accumulate.
		for id, e := range c.entries {
			if !e.expiresAt.After(now) {
				delete(c.entries, id)
				delete(c.order, id)
			}
		}
		live := c.orderL[:0]
		for _, id := range c.orderL {
			if _, isLive := c.entries[id]; isLive {
				live = append(live, id)
			}
		}
		c.orderL = live
	}
	if _, ok := c.entries[userID]; ok {
		// Re-put refreshes the TTL; FIFO position is kept.
		c.entries[userID] = userTenantEntry{tenants: tenants, expiresAt: now.Add(userTenantCacheTTL)}
		return
	}
	if len(c.entries) >= userTenantCacheMax {
		// Evict the oldest live id.
		for i, id := range c.orderL {
			if _, isLive := c.entries[id]; isLive {
				delete(c.entries, id)
				delete(c.order, id)
				c.orderL = append(c.orderL[:i], c.orderL[i+1:]...)
				break
			}
		}
	}
	c.entries[userID] = userTenantEntry{tenants: tenants, expiresAt: now.Add(userTenantCacheTTL)}
	if _, seen := c.order[userID]; !seen {
		c.order[userID] = struct{}{}
		c.orderL = append(c.orderL, userID)
	}
}

// SetNow swaps the clock. Test-only.
func (c *userTenantCache) SetNow(f func() time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = f
}

// meTenantClaims resolves the caller's live tenant list
// (BOOP-328): the user-keyed 60s cache first, then
// store.ListMemberships. The store is the authority — the
// JWT's tenants claim is a mint-time snapshot and would
// keep the TenantSwitcher blind to memberships minted
// after the token was signed. Store failures fail closed
// with 500; the cache is never poisoned by an error.
func (h *Handler) meTenantClaims(ctx context.Context, userID int64) ([]SessionTenantClaim, error) {
	// OPT-3: a nil cache (test-literal Handlers) uses a
	// request-local cache instead of an unsynchronized field
	// write on the request path. Production handlers get the
	// field from NewHandler and share it.
	cache := h.meTenants
	if cache == nil {
		cache = newUserTenantCache()
	}
	if tenants, ok := cache.get(userID); ok {
		return tenants, nil
	}
	ms, err := h.cfg.Store.ListMemberships(ctx, userID)
	if err != nil {
		return nil, err
	}
	// Ordered like ListMemberships (tenant_id asc) and
	// kept as a lightweight {id, role} projection — the
	// switcher's shape.
	tenants := make([]SessionTenantClaim, 0, len(ms))
	for _, m := range ms {
		tenants = append(tenants, SessionTenantClaim{ID: m.TenantID, Role: string(m.Role)})
	}
	cache.put(userID, tenants)
	return tenants, nil
}

// rbacCache reuse note (BOOP-328): RequireTenantRole's
// (user_id, tenant_id) LRU continues to own per-route
// authorization; this cache is read-side only. A role
// change therefore surfaces in the switcher within
// userTenantCacheTTL and on the tenant surface within
// rbacCacheTTL — each stays consistent with its own TTL.

// RequireTenantRole is the BOOP-251a middleware for every
// /api/tenants/<id>/* route. It must sit INSIDE
// RequireSession (the claims come from the context the
// session middleware attached). The tenant id is read from
// the {id} path segment, the role resolved through the
// 60s cache + store, and the request rejected with 403
// when the caller's role ranks below min — or when the
// caller has no membership at all, or when the tenant does
// not exist. The last two share the same 403 shape on
// purpose: whether "acme" exists must not leak to callers
// outside it.
//
// Composition from main.go:
//
//	auth.RequireSession(auth.RequireTenantRole(store.RoleMember, handler))
func (h *Handler) RequireTenantRole(min store.Role, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		claims, ok := ClaimsFromContext(r.Context())
		if !ok {
			// Wiring bug: RequireTenantRole ran
			// without RequireSession outermost. 401,
			// and the log line points at the route.
			h.logger.Error("rbac: no claims in context; RequireSession missing outermost?")
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if h.cfg.Store == nil {
			http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
			return
		}
		tenantID := r.PathValue("id")
		userID, err := strconv.ParseInt(claims.Subject, 10, 64)
		if tenantID == "" || err != nil || userID == 0 {
			// No tenant segment (direct handler call
			// or route pattern drift) or a subject we
			// cannot resolve to a GitHub user id:
			// deny without echoing why.
			h.logger.Debug("rbac: unresolvable subject or tenant", "subject", claims.Subject, "tenant", tenantID)
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		role, known, err := h.tenantRole(r.Context(), userID, tenantID)
		if err != nil {
			// Fail closed on store errors: a
			// transient DB failure must not open a
			// window on the tenant surface.
			h.logger.Warn("rbac: membership lookup failed", "tenant", tenantID, "user", userID, "err", err)
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if !known || roleRank(role) < roleRank(min) {
			h.logger.Debug("rbac: denied", "tenant", tenantID, "user", userID, "role", string(role), "min", string(min))
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

// RequirePlatformAdmin is the BOOP-251d middleware for the
// /api/admin/* surface. The platform_admin claim is
// mint-time state (BOOP_PLATFORM_ADMIN_IDS → Sign), so this
// check is pure claims — no store round trip. It must sit
// INSIDE RequireSession for the same reason
// RequireTenantRole must.
func (h *Handler) RequirePlatformAdmin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		claims, ok := ClaimsFromContext(r.Context())
		if !ok {
			h.logger.Error("rbac: no claims in context; RequireSession missing outermost?")
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if !claims.PlatformAdmin {
			h.logger.Debug("rbac: platform admin denied", "subject", claims.Subject)
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}
