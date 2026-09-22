package webhook

// BOOP-274f: the tenant-scoped audit endpoint.
//
//   GET /api/tenants/<id>/audit
//
// RBAC: tenant member. The audit table is global (a
// single shared events table across tenants); the
// scoping happens in store.ListAuditEventsForTenant,
// which joins the tenant's member list to the actor
// column. Filters: actor (substring), action (exact),
// target_id (exact), from/to (occurred_at bounds),
// cursor (keyset).

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TenantAuditResponse is the body of GET
// /api/tenants/<id>/audit. Mirrors the platform
// /api/audit (admin) shape minus the platform_admin
// claim — the audit_events row is the load-bearing
// entity, not the gate.
type TenantAuditResponse struct {
	Events     []store.AuditEvent `json:"events"`
	NextCursor string             `json:"next_cursor,omitempty"`
}

// TenantAudit serves GET /api/tenants/<id>/audit
// (BOOP-274f). RBAC: tenant member. The handler
// delegates to store.ListAuditEventsForTenant, which
// scopes by the tenant's member list.
func (h *Handler) TenantAudit(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	q := r.URL.Query()
	f := store.ListAuditEventsFilter{
		Actor:    q.Get("actor"),
		Action:   q.Get("action"),
		TargetID: q.Get("target_id"),
	}
	if s := q.Get("from"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			f.From = t
		}
	}
	if s := q.Get("to"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			f.To = t
		}
	}
	limit := 50
	if s := q.Get("limit"); s != "" {
		if n, err := strconv.Atoi(s); err == nil && n > 0 && n <= 500 {
			limit = n
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	events, next, err := h.store.ListAuditEventsForTenant(ctx, tenantID, f, q.Get("cursor"), limit)
	if err != nil {
		h.logger.Warn("tenant audit", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if events == nil {
		events = []store.AuditEvent{}
	}
	writeJSON(w, http.StatusOK, TenantAuditResponse{
		Events:     events,
		NextCursor: next,
	})
}

// AdminTenantAudit serves GET /api/admin/tenants/<id>/audit
// (BOOP-286): the SAME handler body as TenantAudit but on
// the admin widened read — events targeting the tenant
// (admin overrides, pause / offboard rows) are visible next
// to the members' actions. The separate handler (not a flag
// inside TenantAudit) keeps the member surface's scoping
// exactly as BOOP-274f shipped it.
func (h *Handler) AdminTenantAudit(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	q := r.URL.Query()
	f := store.ListAuditEventsFilter{
		Actor:    q.Get("actor"),
		Action:   q.Get("action"),
		TargetID: q.Get("target_id"),
	}
	if s := q.Get("from"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			f.From = t
		}
	}
	if s := q.Get("to"); s != "" {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			f.To = t
		}
	}
	limit := 50
	if s := q.Get("limit"); s != "" {
		if n, err := strconv.Atoi(s); err == nil && n > 0 && n <= 500 {
			limit = n
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	events, next, err := h.store.ListAuditEventsForTenantAdmin(ctx, tenantID, f, q.Get("cursor"), limit)
	if err != nil {
		h.logger.Warn("admin tenant audit", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if events == nil {
		events = []store.AuditEvent{}
	}
	writeJSON(w, http.StatusOK, TenantAuditResponse{
		Events:     events,
		NextCursor: next,
	})
}
