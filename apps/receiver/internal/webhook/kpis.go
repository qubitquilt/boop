package webhook

// BOOP-274g: the tenant KPI block.
//
//   GET /api/tenants/<id>/kpis
//
// Returns the home-page summary the tenant UI renders
// in its KPI strip:
//
//   - reviews_today        count of runs created today
//                          (UTC midnight to now)
//   - daily_review_limit   the tenant's plan cap
//   - success_rate         succeeded / total over the
//                          last 30 days
//   - cost_this_month      sum of telemetry.cost_usd
//                          for the tenant in the
//                          calendar month (UTC)
//   - monthly_budget_usd   the tenant's plan cap
//                          (openrouter_monthly_budget_usd)
//   - active_members       distinct user_id count on
//                          the tenant's membership rows
//
// RBAC: tenant member.

import (
	"context"
	"net/http"
)

// TenantKPIs serves GET /api/tenants/<id}/kpis
// (BOOP-274g). RBAC: tenant member. Delegates to
// store.TenantKPIBlock for the six-number summary.
func (h *Handler) TenantKPIs(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	kpis, err := h.store.TenantKPIBlock(ctx, tenantID)
	if err != nil {
		h.logger.Warn("tenant kpis", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, kpis)
}
