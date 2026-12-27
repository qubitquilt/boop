package webhook

// BOOP-573 (#1083): coding-run outcome endpoint for runner reporting.
//
//	POST /api/runs/{id}/coding-result
//	     Record one coding run's outcome against its plan: add the
//	     run's cost to the plan's accumulated coding cost and, when
//	     the run opened a pull request, record the PR coordinates on
//	     the plan item with a plan_item_has_pr edge row. Restricted
//	     to runs executing under the coding profile.

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

type codingResultRequest struct {
	PlanID     string  `json:"plan_id"`
	PlanItemID string  `json:"plan_item_id"`
	Owner      string  `json:"owner,omitempty"`
	Repo       string  `json:"repo,omitempty"`
	PRNumber   int     `json:"pr_number,omitempty"`
	PRURL      string  `json:"pr_url,omitempty"`
	CostUSD    float64 `json:"cost_usd,omitempty"`
}

// RecordCodingResult handles POST /api/runs/{id}/coding-result.
func (h *Handler) RecordCodingResult(w http.ResponseWriter, r *http.Request) {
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
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, planMaxBodyBytes))
	dec.DisallowUnknownFields()
	var body codingResultRequest
	if err := dec.Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		writeParamError(w, "body", "invalid json")
		return
	}
	if strings.TrimSpace(body.PlanID) == "" {
		writeParamError(w, "plan_id", "is required")
		return
	}
	if strings.TrimSpace(body.PlanItemID) == "" {
		writeParamError(w, "plan_item_id", "is required")
		return
	}
	if body.PRNumber < 0 {
		writeParamError(w, "pr_number", "must be non-negative")
		return
	}
	if body.CostUSD < 0 || math.IsNaN(body.CostUSD) || math.IsInf(body.CostUSD, 0) {
		writeParamError(w, "cost_usd", "must be a finite non-negative number")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	run, err := h.store.GetRun(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Info("record coding result: run not yet persisted", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.logger.Warn("record coding result: lookup run", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	facet := store.FacetOrDefault(run.Facet)
	if facet != store.ProfileCoding {
		h.logger.Warn("record coding result denied: non-coding run", "run", id, "facet", facet)
		http.Error(w, "forbidden: coding profile required", http.StatusForbidden)
		return
	}

	stored, err := h.store.RecordCodingOutcome(ctx, store.CodingOutcomeParams{
		TenantID:   run.TenantID,
		PlanID:     strings.TrimSpace(body.PlanID),
		ItemID:     strings.TrimSpace(body.PlanItemID),
		Owner:      strings.TrimSpace(body.Owner),
		Repo:       strings.TrimSpace(body.Repo),
		PRNumber:   body.PRNumber,
		PRURL:      strings.TrimSpace(body.PRURL),
		CostUSD:    body.CostUSD,
	})
	if err != nil {
		switch {
		case errors.Is(err, store.ErrUnknownPlan), errors.Is(err, store.ErrUnknownPlanItem):
			http.Error(w, "plan or plan item not found", http.StatusNotFound)
			return
		case errors.Is(err, store.ErrInvalidPlan):
			writeParamError(w, "body", err.Error())
			return
		default:
			h.logger.Warn("record coding result", "run", id, "plan", body.PlanID, "item", body.PlanItemID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	// BOOP-574 (#1084): wake the plan's foreman workflow. A reported
	// pull request is the coder's completion; a cost-only report is
	// the failed test gate. The signal is a hint — the workflow
	// re-reads the plan row before acting.
	if body.PRNumber > 0 {
		h.notifyForeman(stored.ID, ForemanSignalCoderDone(strings.TrimSpace(body.PlanItemID)))
	} else {
		h.notifyForeman(stored.ID, ForemanSignalCoderFailed(strings.TrimSpace(body.PlanItemID)))
	}
	writeJSON(w, http.StatusOK, planOpenAPI(stored))
}
