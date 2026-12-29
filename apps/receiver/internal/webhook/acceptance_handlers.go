package webhook

// BOOP-556 (#1066): tenant read endpoints for acceptance results and
// merge records. The runner owns publication (POST /api/runs/{id}/verdict
// and POST /api/runs/{id}/merge-record); these handlers project those
// durable rows for the tenant console. All four are session + member gated
// in main.go.

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

func acceptanceResultOpenAPI(r store.AcceptanceResult) openapi.AcceptanceResult {
	out := openapi.AcceptanceResult{
		RunId:      r.RunID,
		Attempt:    r.Attempt,
		Dimension:  openapi.CriterionDimension(r.Dimension),
		Question:   r.Question,
		Answer:     r.Answer,
		Met:        r.Met,
		Evidence:   r.Evidence,
		RecordedAt: r.RecordedAt,
		Threshold:  openapi.CriterionThreshold(r.Threshold),
	}
	if r.Confidence != nil {
		c := float32(*r.Confidence)
		out.Confidence = &c
	}
	if r.Source != "" {
		src := r.Source
		out.Source = &src
	}
	return out
}

func writeAcceptanceResults(w http.ResponseWriter, results []store.AcceptanceResult) {
	out := make([]openapi.AcceptanceResult, 0, len(results))
	for _, r := range results {
		out = append(out, acceptanceResultOpenAPI(r))
	}
	writeJSON(w, http.StatusOK, openapi.TenantAcceptanceResultsResponse{Results: out})
}

func parseTenantPRPath(w http.ResponseWriter, r *http.Request) (tenantID, owner, repo string, number int, ok bool) {
	tenantID = r.PathValue("id")
	owner = r.PathValue("owner")
	repo = r.PathValue("repo")
	parsed, err := strconv.Atoi(r.PathValue("number"))
	if tenantID == "" || owner == "" || repo == "" || err != nil || parsed <= 0 {
		http.Error(w, "invalid pull request coordinates", http.StatusBadRequest)
		return "", "", "", 0, false
	}
	return tenantID, owner, repo, parsed, true
}

// TenantRunAcceptanceResults handles
// GET /api/tenants/{id}/runs/{runID}/acceptance-results.
func (h *Handler) TenantRunAcceptanceResults(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	runID := r.PathValue("runID")
	if tenantID == "" || runID == "" {
		http.Error(w, "missing path params", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	results, err := h.store.AcceptanceResultsForRun(ctx, tenantID, runID)
	switch {
	case errors.Is(err, store.ErrUnknownRun):
		http.Error(w, "run not found", http.StatusNotFound)
		return
	case errors.Is(err, store.ErrUnknownRunVerdict):
		writeAcceptanceResults(w, nil)
		return
	case err != nil:
		h.logger.Warn("tenant run acceptance results", "tenant", tenantID, "run", runID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeAcceptanceResults(w, results)
}

// TenantPRAcceptanceResults handles
// GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/acceptance-results.
func (h *Handler) TenantPRAcceptanceResults(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID, owner, repo, number, ok := parseTenantPRPath(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if _, err := h.store.GetPR(ctx, tenantID, owner, repo, number); err != nil {
		if errors.Is(err, store.ErrUnknownPR) {
			http.Error(w, "unknown pr", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant pr acceptance results pr lookup", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	results, err := h.store.AcceptanceResultsForPR(ctx, tenantID, owner, repo, number)
	switch {
	case errors.Is(err, store.ErrUnknownRunVerdict):
		writeAcceptanceResults(w, nil)
		return
	case err != nil:
		h.logger.Warn("tenant pr acceptance results", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeAcceptanceResults(w, results)
}

// TenantGoalAcceptanceResults handles
// GET /api/tenants/{id}/goals/{goalId}/acceptance-results.
func (h *Handler) TenantGoalAcceptanceResults(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID := r.PathValue("id")
	goalID := r.PathValue("goalId")
	if tenantID == "" || goalID == "" {
		http.Error(w, "missing path params", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	results, err := h.store.AcceptanceResultsForGoal(ctx, tenantID, goalID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownGoal) {
			http.Error(w, "goal not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant goal acceptance results", "tenant", tenantID, "goal", goalID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeAcceptanceResults(w, results)
}

// TenantPRMergeRecords handles
// GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/merge-records.
func (h *Handler) TenantPRMergeRecords(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	tenantID, owner, repo, number, ok := parseTenantPRPath(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	if _, err := h.store.GetPR(ctx, tenantID, owner, repo, number); err != nil {
		if errors.Is(err, store.ErrUnknownPR) {
			http.Error(w, "unknown pr", http.StatusNotFound)
			return
		}
		h.logger.Warn("tenant pr merge records pr lookup", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	records, err := h.store.ListMergeRecordsForPR(ctx, tenantID, owner, repo, number)
	if err != nil {
		h.logger.Warn("tenant pr merge records", "tenant", tenantID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	out := make([]openapi.MergeRecord, 0, len(records))
	for _, rec := range records {
		out = append(out, mergeRecordOpenAPI(rec))
	}
	writeJSON(w, http.StatusOK, openapi.TenantMergeRecordsResponse{Records: out})
}
