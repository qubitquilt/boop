package webhook

// BOOP-318: the addressed-detection signal.
//
// The runner asks once per review which finding types this tenant has
// repeatedly left unaddressed. The answer is scoped to the run's tenant
// (from the run row, never the body), so one tenant's habits cannot
// change another's review. The endpoint is runner-token gated like the
// other per-run reads.

import (
	"errors"
	"net/http"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func (h *Handler) AddressedSignal(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	run, err := h.store.GetRun(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("addressed signal: get run", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	signals, err := h.store.SuppressedFindingTypes(r.Context(), run.TenantID)
	if err != nil {
		h.logger.Warn("addressed signal: aggregate", "run", id, "tenant", run.TenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"suppressed": signals})
}
