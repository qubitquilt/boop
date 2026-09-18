package webhook

// BOOP-275e: the per-tenant billing overview.
//
//	GET /api/admin/billing
//
// The Stripe fields are stubbed for now (the store's
// PlatformBillingRow contract): an empty customer /
// subscription / status="stubbed" until the follow-up
// ticket lands the real integration. Today the endpoint
// serves the plan-ladder price + the calendar month's
// actual spend, so the admin UI's billing column renders
// from live data.
import (
	"context"
	"net/http"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// AdminBillingResponse is the body of GET /api/admin/billing
// (BOOP-275e).
type AdminBillingResponse struct {
	Tenants []store.PlatformBillingRow `json:"tenants"`
}

// AdminBilling serves GET /api/admin/billing (BOOP-275e).
// Per-tenant billing overview; the Stripe shape is stubbed
// pending the follow-up ticket.
func (h *Handler) AdminBilling(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	rows, err := h.store.PlatformBilling(ctx)
	if err != nil {
		h.logger.Warn("admin billing", "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, AdminBillingResponse{Tenants: rows})
}
