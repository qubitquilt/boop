package webhook

// Prior-findings persistence (BOOP-347).
//
// The runner classifies every prior finding on a re-review
// (fixed / still-open / not-verifiable) and previously had nowhere to put
// the answer: it reached prior-findings.json in the LOCAL bundle only. These
// endpoints make the classification a row so a retrospective in production
// can read it.
//
// The POST is a runner endpoint like every other in findings.go: gated on
// X-BOOP-Runner-Token, capped with MaxBytesReader, and 202 when the run row
// is not visible yet so the runner retries rather than drops the write.
//
// A retried POST is a no-op rather than a duplicate (ON CONFLICT DO NOTHING
// in the store), which is what makes the at-least-once delivery safe.

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// priorFindingsRequest is the body of POST /api/runs/:id/prior_findings.
//
// Summary is accepted for logging and ignored for storage: the store
// recomputes it from the rows so the rollup cannot drift from the data.
type priorFindingsRequest struct {
	Findings []priorFindingItem `json:"findings"`
	Summary  *struct {
		Total         int `json:"total"`
		Fixed         int `json:"fixed"`
		StillOpen     int `json:"still_open"`
		NotVerifiable int `json:"not_verifiable"`
	} `json:"summary,omitempty"`
}

type priorFindingItem struct {
	FindingID string  `json:"finding_id"`
	Status    string  `json:"status"`
	// BOOP-374: the pr_findings fingerprint the row was matched
	// against, when the runner's input came from the open set.
	// Absent on legacy rows (whole-history input) — those make no
	// state transition.
	Fingerprint string  `json:"fingerprint,omitempty"`
	Rationale   *string `json:"rationale,omitempty"`
}

// PriorFindingsPost handles POST /api/runs/:id/prior_findings.
func (h *Handler) PriorFindingsPost(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	// BOOP-213: the HMAC anchors on the URL :id, so a token minted for Job A
	// cannot write Job B's classification.
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var body priorFindingsRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	rows := make([]store.PriorFinding, 0, len(body.Findings))
	transitions := make([]store.PriorFindingTransition, 0, len(body.Findings))
	for _, f := range body.Findings {
		if f.FindingID == "" {
			http.Error(w, "finding_id is required", http.StatusBadRequest)
			return
		}
		// An unrecognized status is dropped rather than coerced, per
		// store.ValidPriorStatus. Do not 400: one bad row should not lose
		// the seventeen good ones.
		if !store.ValidPriorStatus(f.Status) {
			h.logger.Warn("prior findings: dropping unknown status",
				"run", id, "finding_id", f.FindingID, "status", f.Status)
			continue
		}
		rows = append(rows, store.PriorFinding{
			RunID:     id,
			FindingID: f.FindingID,
			Status:    f.Status,
			Rationale: f.Rationale,
		})
		// BOOP-374: fingerprinted rows drive pr_findings.state.
		// The transition applies inside the same transaction as
		// the classification rows, gated on the row being new, so
		// a retried POST re-transitions nothing.
		if f.Fingerprint != "" {
			transitions = append(transitions, store.PriorFindingTransition{
				FindingID:   f.FindingID,
				Fingerprint: f.Fingerprint,
				Status:      f.Status,
			})
		}
	}
	if err := h.store.RecordPriorFindingsWithTransitions(r.Context(), id, rows, transitions); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Info("prior findings: run not yet persisted, runner should retry on next stage", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.logger.Warn("record prior findings", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if len(transitions) > 0 {
		h.logger.Info("prior findings recorded", "run", id, "rows", len(rows), "transitions", len(transitions))
	} else {
		h.logger.Info("prior findings recorded", "run", id, "rows", len(rows))
	}
	// BOOP-376: resolve the GitHub review thread behind every
	// finding this run resolved. Best-effort — the internal state
	// is authoritative and already resolved.
	h.maybeResolveThreads(r.Context(), id, transitions)
	w.WriteHeader(http.StatusNoContent)
}

// PriorFindingsGet handles GET /api/runs/:id/prior_findings. This is the
// read side BOOP-346's online evidence builder and BOOP-354's admin rollup
// use. Open within the cluster, like the other per-run GETs.
func (h *Handler) PriorFindingsGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	rows, err := h.store.PriorFindingsForRun(r.Context(), id)
	if err != nil {
		h.logger.Warn("list prior findings", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if rows == nil {
		rows = []store.PriorFinding{}
	}
	summary, err := h.store.PriorFindingsSummaryForRun(r.Context(), id)
	if err != nil {
		h.logger.Warn("prior findings summary", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"findings": rows,
		"summary":  summary,
	})
}