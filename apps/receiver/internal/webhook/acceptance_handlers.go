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
		Attempt:    r.Attempt,
		Dimension:  openapi.CriterionDimension(r.Dimension),
		Question:   r.Question,
		Answer:     r.Answer,
		Met:        r.Met,
		Evidence:   r.Evidence,
		RecordedAt: r.RecordedAt,
		Threshold:  openapi.CriterionThreshold(r.Threshold),
	}
	if r.RunID != "" {
		runID := r.RunID
		out.RunId = &runID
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

// acceptanceRead shares the nil-store guard, bounded request context, and
// store-error mapping across the four tenant read handlers. It returns true
// when read succeeded (so the caller writes its response), and has already
// written the HTTP error or empty-result response otherwise.
func (h *Handler) acceptanceRead(
	w http.ResponseWriter,
	r *http.Request,
	label string,
	attrs []any,
	read func(ctx context.Context) error,
) bool {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return false
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	err := read(ctx)
	switch {
	case err == nil:
		return true
	case errors.Is(err, store.ErrUnknownRun), errors.Is(err, store.ErrUnknownPR):
		http.Error(w, "not found", http.StatusNotFound)
		return false
	case errors.Is(err, store.ErrUnknownGoal):
		http.Error(w, "goal not found", http.StatusNotFound)
		return false
	case errors.Is(err, store.ErrUnknownRunVerdict):
		// A run or PR with no verdict yet is an empty result, not a failure.
		writeAcceptanceResults(w, nil)
		return false
	default:
		h.logger.Warn(label, append(attrs, "err", err)...)
		http.Error(w, "store error", http.StatusInternalServerError)
		return false
	}
}

// TenantRunAcceptanceResults handles
// GET /api/tenants/{id}/runs/{runID}/acceptance-results.
func (h *Handler) TenantRunAcceptanceResults(w http.ResponseWriter, r *http.Request) {
	tenantID := r.PathValue("id")
	runID := r.PathValue("runID")
	if tenantID == "" || runID == "" {
		http.Error(w, "missing path params", http.StatusBadRequest)
		return
	}
	var results []store.AcceptanceResult
	if !h.acceptanceRead(w, r, "tenant run acceptance results",
		[]any{"tenant", tenantID, "run", runID},
		func(ctx context.Context) error {
			var err error
			results, err = h.store.AcceptanceResultsForRun(ctx, tenantID, runID)
			return err
		}) {
		return
	}
	writeAcceptanceResults(w, results)
}

// TenantPRAcceptanceResults handles
// GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/acceptance-results.
func (h *Handler) TenantPRAcceptanceResults(w http.ResponseWriter, r *http.Request) {
	tenantID, owner, repo, number, ok := parseTenantPRPath(w, r)
	if !ok {
		return
	}
	var results []store.AcceptanceResult
	if !h.acceptanceRead(w, r, "tenant pr acceptance results",
		[]any{"tenant", tenantID, "owner", owner, "repo", repo, "pr", number},
		func(ctx context.Context) error {
			if _, err := h.store.GetPR(ctx, tenantID, owner, repo, number); err != nil {
				return err
			}
			var err error
			results, err = h.store.AcceptanceResultsForPR(ctx, tenantID, owner, repo, number)
			return err
		}) {
		return
	}
	writeAcceptanceResults(w, results)
}

// TenantGoalAcceptanceResults handles
// GET /api/tenants/{id}/goals/{goalId}/acceptance-results.
func (h *Handler) TenantGoalAcceptanceResults(w http.ResponseWriter, r *http.Request) {
	tenantID := r.PathValue("id")
	goalID := r.PathValue("goalId")
	if tenantID == "" || goalID == "" {
		http.Error(w, "missing path params", http.StatusBadRequest)
		return
	}
	var results []store.AcceptanceResult
	if !h.acceptanceRead(w, r, "tenant goal acceptance results",
		[]any{"tenant", tenantID, "goal", goalID},
		func(ctx context.Context) error {
			var err error
			results, err = h.store.AcceptanceResultsForGoal(ctx, tenantID, goalID)
			return err
		}) {
		return
	}
	writeAcceptanceResults(w, results)
}

// TenantPRMergeRecords handles
// GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/merge-records.
func (h *Handler) TenantPRMergeRecords(w http.ResponseWriter, r *http.Request) {
	tenantID, owner, repo, number, ok := parseTenantPRPath(w, r)
	if !ok {
		return
	}
	var records []store.MergeRecord
	if !h.acceptanceRead(w, r, "tenant pr merge records",
		[]any{"tenant", tenantID, "owner", owner, "repo", repo, "pr", number},
		func(ctx context.Context) error {
			if _, err := h.store.GetPR(ctx, tenantID, owner, repo, number); err != nil {
				return err
			}
			var err error
			records, err = h.store.ListMergeRecordsForPR(ctx, tenantID, owner, repo, number)
			return err
		}) {
		return
	}
	out := make([]openapi.MergeRecord, 0, len(records))
	for _, rec := range records {
		out = append(out, mergeRecordOpenAPI(rec))
	}
	writeJSON(w, http.StatusOK, openapi.TenantMergeRecordsResponse{Records: out})
}
