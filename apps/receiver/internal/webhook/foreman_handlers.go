package webhook

// BOOP-574 (#1084): coding-foreman receiver endpoints.
//
//   - POST /api/tenants/{id}/plans/{planId}/approve — the tenant
//     approval transition (trust envelope decision 3), session +
//     tenant-admin gated like theme confirmation. Records actor and
//     time on the plan and wakes the foreman workflow.
//   - POST /api/runs/{id}/merge-record — a foreman run reports one
//     merge attempt (the BOOP-556 receiver record). Job-token gated
//     on the coding-foreman profile; a protection refusal halts the
//     plan inside the store transaction.
//   - POST /api/runs/{id}/foreman-slice-result — a foreman slice Job
//     reports its outcome so the durable foreman workflow advances.
//     Job-token gated on the coding-foreman profile; the plan must
//     exist for the run's tenant or the report is refused.
import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// mergeRecordOpenAPI maps a stored merge record onto its wire shape.
func mergeRecordOpenAPI(rec store.MergeRecord) openapi.MergeRecord {
	out := openapi.MergeRecord{
		Id:                rec.ID,
		TenantId:          rec.TenantID,
		PlanId:            rec.PlanID,
		PlanItemId:        rec.PlanItemID,
		Owner:             rec.Owner,
		Repo:              rec.Repo,
		PrNumber:          rec.PRNumber,
		HeadSha:           rec.HeadSHA,
		Outcome:           openapi.MergeRecordOutcome(rec.Outcome),
		CreatedAt:         rec.CreatedAt,
		GoalThresholdsMet: &rec.GoalThresholdsMet,
	}
	if rec.ForemanRunID != "" {
		out.ForemanRunId = &rec.ForemanRunID
	}
	if rec.GoalID != "" {
		out.GoalId = &rec.GoalID
	}
	if rec.PRURL != "" {
		out.PrUrl = &rec.PRURL
	}
	if rec.MergeCommitSHA != "" {
		out.MergeCommitSha = &rec.MergeCommitSHA
	}
	if rec.VerdictOutcome != "" {
		out.VerdictOutcome = &rec.VerdictOutcome
	}
	return out
}

// TenantPlanApprove handles POST /api/tenants/{id}/plans/{planId}/approve.
func (h *Handler) TenantPlanApprove(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	planID := r.PathValue("planId")
	actor := ""
	if claims, ok := auth.ClaimsFromContext(r.Context()); ok {
		actor = claims.Subject
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	plan, err := h.store.ApprovePlan(ctx, id, planID, actor)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrUnknownPlan):
			http.Error(w, "plan not found", http.StatusNotFound)
			return
		case errors.Is(err, store.ErrPlanNotAwaitingApproval):
			http.Error(w, "plan is not awaiting approval", http.StatusConflict)
			return
		default:
			h.logger.Warn("tenant plan approve", "tenant", id, "plan", planID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	h.notifyForeman(planID, ForemanSignalApproval())
	dto := planOpenAPI(plan)
	writeJSON(w, http.StatusOK, openapi.TenantGoalPlanResponse{Plan: &dto})
}

// mergeRecordRequest is the merge-record POST body.
type mergeRecordRequest struct {
	PlanID            string `json:"plan_id"`
	PlanItemID        string `json:"plan_item_id"`
	GoalID            string `json:"goal_id,omitempty"`
	Owner             string `json:"owner"`
	Repo              string `json:"repo"`
	PRNumber          int    `json:"pr_number"`
	PRURL             string `json:"pr_url,omitempty"`
	HeadSHA           string `json:"head_sha"`
	MergeCommitSHA    string `json:"merge_commit_sha,omitempty"`
	VerdictOutcome    string `json:"verdict_outcome,omitempty"`
	GoalThresholdsMet bool   `json:"goal_thresholds_met"`
	Outcome           string `json:"outcome"`
}

// RecordMergeRecord handles POST /api/runs/{id}/merge-record.
func (h *Handler) RecordMergeRecord(w http.ResponseWriter, r *http.Request) {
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
	var body mergeRecordRequest
	if err := dec.Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		writeParamError(w, "body", "invalid json")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	run, err := h.store.GetRun(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Info("record merge: run not yet persisted", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.logger.Warn("record merge: lookup run", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if facet := store.FacetOrDefault(run.Facet); facet != store.ProfileCodingForeman {
		h.logger.Warn("record merge denied: non-foreman run", "run", id, "facet", facet)
		http.Error(w, "forbidden: coding-foreman profile required", http.StatusForbidden)
		return
	}
	rec, err := h.store.RecordMerge(ctx, store.RecordMergeParams{
		TenantID:          run.TenantID,
		PlanID:            strings.TrimSpace(body.PlanID),
		PlanItemID:        strings.TrimSpace(body.PlanItemID),
		ForemanRunID:      id,
		GoalID:            strings.TrimSpace(body.GoalID),
		Owner:             strings.TrimSpace(body.Owner),
		Repo:              strings.TrimSpace(body.Repo),
		PRNumber:          body.PRNumber,
		PRURL:             strings.TrimSpace(body.PRURL),
		HeadSHA:           strings.TrimSpace(body.HeadSHA),
		MergeCommitSHA:    strings.TrimSpace(body.MergeCommitSHA),
		VerdictOutcome:    strings.TrimSpace(body.VerdictOutcome),
		GoalThresholdsMet: body.GoalThresholdsMet,
		Outcome:           store.MergeRecordOutcome(strings.TrimSpace(body.Outcome)),
	})
	if err != nil {
		switch {
		case errors.Is(err, store.ErrUnknownPlan), errors.Is(err, store.ErrUnknownPlanItem):
			http.Error(w, "plan or plan item not found", http.StatusNotFound)
			return
		case errors.Is(err, store.ErrInvalidMergeRecord):
			writeParamError(w, "body", err.Error())
			return
		default:
			h.logger.Warn("record merge", "run", id, "plan", body.PlanID, "item", body.PlanItemID, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	h.notifyForeman(rec.PlanID, ForemanSignalMerge(string(rec.Outcome)))
	writeJSON(w, http.StatusOK, mergeRecordOpenAPI(rec))
}

// foremanSliceResultRequest is the slice-result POST body.
type foremanSliceResultRequest struct {
	PlanID  string `json:"plan_id"`
	Slice   string `json:"slice"`
	Outcome string `json:"outcome"`
}

// RecordForemanSliceResult handles POST /api/runs/{id}/foreman-slice-result.
func (h *Handler) RecordForemanSliceResult(w http.ResponseWriter, r *http.Request) {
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
	var body foremanSliceResultRequest
	if err := dec.Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		writeParamError(w, "body", "invalid json")
		return
	}
	planID := strings.TrimSpace(body.PlanID)
	sliceKind := strings.TrimSpace(body.Slice)
	outcome := strings.TrimSpace(body.Outcome)
	if planID == "" {
		writeParamError(w, "plan_id", "is required")
		return
	}
	if sliceKind == "" {
		writeParamError(w, "slice", "is required")
		return
	}
	if outcome == "" || len(outcome) > 128 || strings.ContainsAny(outcome, " \t\r\n") {
		writeParamError(w, "outcome", "is required and must be a single token")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	run, err := h.store.GetRun(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Info("record foreman slice result: run not yet persisted", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.logger.Warn("record foreman slice result: lookup run", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if facet := store.FacetOrDefault(run.Facet); facet != store.ProfileCodingForeman {
		h.logger.Warn("record foreman slice result denied: non-foreman run", "run", id, "facet", facet)
		http.Error(w, "forbidden: coding-foreman profile required", http.StatusForbidden)
		return
	}
	if _, err := h.store.GetPlanByID(ctx, run.TenantID, planID); err != nil {
		if errors.Is(err, store.ErrUnknownPlan) {
			http.Error(w, "plan not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("record foreman slice result: load plan", "run", id, "plan", planID, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	h.notifyForeman(planID, ForemanSignalSlice(outcome))
	// 200, not 202: the report is committed once notified. The
	// runner posts with requiresCommittedWrite semantics, under
	// which a 202 means "run not yet persisted, retry" — the 202
	// above for an unknown run keeps that retry meaning.
	w.WriteHeader(http.StatusOK)
}
