package webhook

// BOOP-275g: admin tenant management.
//
//	GET  /api/admin/tenants          (list, filter + cursor)
//	POST /api/admin/tenants/<id>/pause
//	POST /api/admin/tenants/<id>/resume
//
// The repos-provisioning route (BOOP-214e) reuses
// OnboardTenantRepo and lives in onboarding.go; main.go
// composes every route here behind
// RequireSession(RequirePlatformAdmin(...)) (BOOP-325).
import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// AdminTenantListResponse is the body of
// GET /api/admin/tenants (BOOP-275g).
type AdminTenantListResponse = store.PlatformTenantPage

// AdminTenantList serves GET /api/admin/tenants
// (BOOP-275g). Filter: q (display-name / id substring).
// Cursor + limit keep the store's keyset convention.
func (h *Handler) AdminTenantList(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	limit := 50
	if s := q.Get("limit"); s != "" {
		parsed, err := strconv.Atoi(s)
		if err != nil {
			writeListParamError(w, "limit", "must be an integer")
			return
		}
		if parsed <= 0 || parsed > 200 {
			writeListParamError(w, "limit", "must be between 1 and 200")
			return
		}
		limit = parsed
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	page, err := h.store.PlatformListTenants(ctx, q.Get("q"), q.Get("cursor"), limit)
	if err != nil {
		h.logger.Warn("admin tenant list", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, page)
}

// AdminTenantPauseAction is the JSON body/echo the pause
// / resume endpoints answer with.
type AdminTenantPauseAction struct {
	TenantID string `json:"tenant_id"`
	Paused   bool   `json:"paused"`
}

// AdminTenantPause serves POST /api/admin/tenants/<id>/pause
// (BOOP-275g). Writes the `tenant.pause` audit row with the
// session actor so "who paused this tenant?" has an answer.
func (h *Handler) AdminTenantPause(w http.ResponseWriter, r *http.Request) {
	h.pauseTenant(w, r, true, "tenant.pause")
}

// AdminTenantResume serves POST /api/admin/tenants/<id>/resume
// (BOOP-275g).
func (h *Handler) AdminTenantResume(w http.ResponseWriter, r *http.Request) {
	h.pauseTenant(w, r, false, "tenant.resume")
}

func (h *Handler) pauseTenant(w http.ResponseWriter, r *http.Request, paused bool, action string) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	if tenantID == "" {
		http.Error(w, "missing tenant id", http.StatusBadRequest)
		return
	}
	// The pre-check uses the same bounded timeout as the
	// other store reads (bare r.Context() would inherit the
	// server's looser ceiling).
	checkCtx, cancelCheck := context.WithTimeout(r.Context(), storeQueryTimeout)
	if _, err := h.store.GetTenant(checkCtx, tenantID); err != nil {
		cancelCheck()
		if errors.Is(err, store.ErrUnknownTenant) {
			http.Error(w, "unknown tenant", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin tenant pause lookup", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	cancelCheck()
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if err := h.store.PauseTenant(ctx, tenantID, paused); err != nil {
		h.logger.Warn("admin tenant pause", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Audit row: the pause / resume is a compliance-relevant
	// platform action; an audit gap must be visible.
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   action,
		Actor:    sessionActor(r),
		TargetID: tenantID,
		Details:  store.MarshalDetails(map[string]any{"paused": paused, "ip": clientIP(r)}),
	}); err != nil {
		h.logger.Warn("admin tenant pause audit", "tenant", tenantID, "err", err)
	}
	writeJSON(w, http.StatusOK, AdminTenantPauseAction{TenantID: tenantID, Paused: paused})
}
