package webhook

// BOOP-534 (#1044): runner-to-receiver persistence endpoints for
// two-dimension PR review verdicts (ticket-completion, code-correctness).
//
//	POST /api/runs/{id}/verdict
//	     Record or update the verdict for (run_id, attempt).
//
//	GET  /api/runs/{id}/verdict[?attempt=N]
//	     Retrieve the verdict for the given attempt, or the latest attempt.
//
// Both endpoints are gated on the per-Job token (X-BOOP-Runner-Token).

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

type recordVerdictRequest struct {
	Attempt           int                    `json:"attempt"`
	Outcome           string                 `json:"outcome"`
	TicketCompletion  store.DimensionVerdict `json:"ticket_completion"`
	CodeCorrectness   store.DimensionVerdict `json:"code_correctness"`
	Missing           []string               `json:"missing,omitempty"`
	LinkedIssueRef    string                 `json:"linked_issue_ref,omitempty"`
	LinkedIssueDigest string                 `json:"linked_issue_digest,omitempty"`
}

// RecordRunVerdict handles POST /api/runs/{id}/verdict.
func (h *Handler) RecordRunVerdict(w http.ResponseWriter, r *http.Request) {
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
	var body recordVerdictRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32768)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if body.Attempt < 1 {
		http.Error(w, "attempt must be a positive integer", http.StatusBadRequest)
		return
	}
	if body.Outcome != store.VerdictOutcomeMet && body.Outcome != store.VerdictOutcomeNotMet {
		http.Error(w, "outcome must be met or not_met", http.StatusBadRequest)
		return
	}
	if body.LinkedIssueDigest != "" && !isHexDigest(body.LinkedIssueDigest) {
		http.Error(w, "linked_issue_digest must be 64 lowercase hex characters", http.StatusBadRequest)
		return
	}
	v := store.RunVerdict{
		RunID:             id,
		Attempt:           body.Attempt,
		Outcome:           body.Outcome,
		TicketCompletion:  body.TicketCompletion,
		CodeCorrectness:   body.CodeCorrectness,
		Missing:           body.Missing,
		LinkedIssueRef:    body.LinkedIssueRef,
		LinkedIssueDigest: body.LinkedIssueDigest,
	}
	if err := h.store.UpsertRunVerdict(r.Context(), v); err != nil {
		switch {
		case errors.Is(err, store.ErrUnknownRun):
			h.logger.Info("record verdict: run not yet persisted", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		case errors.Is(err, store.ErrInvalidRunVerdict):
			h.logger.Warn("record verdict: invalid payload", "run", id, "attempt", body.Attempt, "err", err)
			http.Error(w, "invalid verdict", http.StatusBadRequest)
			return
		default:
			h.logger.Warn("record verdict", "run", id, "attempt", body.Attempt, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	// BOOP-574 (#1084): wake the foreman workflow of the plan whose
	// item opened this pull request, if any. Ordinary pull requests
	// have no plan item and no-op here.
	if run, runErr := h.store.GetRun(r.Context(), id); runErr == nil {
		if item, itemErr := h.store.PlanItemByPRRef(r.Context(), run.TenantID, store.FormatPRRef(run.Owner, run.Repo, run.PRNumber)); itemErr == nil {
			h.notifyForeman(item.PlanID, ForemanSignalVerdict(item.ID))
		}
	}
	stored, err := h.store.GetRunVerdict(r.Context(), id, body.Attempt)
	if err != nil {
		h.logger.Warn("read back verdict", "run", id, "attempt", body.Attempt, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, stored)
}

// GetRunVerdict handles GET /api/runs/{id}/verdict.
func (h *Handler) GetRunVerdict(w http.ResponseWriter, r *http.Request) {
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
	var (
		verdict store.RunVerdict
		err     error
	)
	if rawAttempt := r.URL.Query().Get("attempt"); rawAttempt != "" {
		attempt, convErr := strconv.Atoi(rawAttempt)
		if convErr != nil || attempt < 1 {
			http.Error(w, "invalid attempt", http.StatusBadRequest)
			return
		}
		verdict, err = h.store.GetRunVerdict(r.Context(), id, attempt)
	} else {
		verdict, err = h.store.GetLatestRunVerdict(r.Context(), id)
	}
	if err != nil {
		if errors.Is(err, store.ErrUnknownRunVerdict) {
			http.Error(w, "verdict not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("get verdict", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, verdict)
}
