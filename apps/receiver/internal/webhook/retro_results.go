package webhook

// Retrospective result intake (BOOP-353).
//
// The write path. Without it the feature has an expensive producer and no
// consumer.
//
// Two decisions worth stating up front:
//
//   - 202 on a not-yet-visible run. The runner's helpers return
//     store.ErrUnknownRun for anything that can hit a missing run and the
//     POST handlers map it to 202 specifically, so a write racing a run row
//     is retried rather than lost. A retrospective's result arriving seconds
//     after its target run row is exactly that race.
//
//   - The 64 KiB body cap is NOT the default; it is a real constraint. A
//     25-finding retrospective with three evidence pointers each and a
//     suggested_change per observation can exceed it. Rather than raise the
//     cap to 512 KiB and let a runaway retro ship a 4 MB body, the retro Job
//     POSTs its narrative as an artifact and this endpoint stores the
//     REFERENCES plus the counters. That is why BOOP-346's exit criterion
//     requires every claim to cite a concrete pointer: the pointers have to
//     be resolvable, and a pointer is a RustFS key or a DB row id, not prose.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

type retroResultRequest struct {
	Verdicts []struct {
		FindingID string `json:"finding_id"`
		Verdict   string `json:"verdict"`
		Rationale string `json:"rationale"`
	} `json:"verdicts"`
	Observations []struct {
		Subsystem       string   `json:"subsystem"`
		Signature       string   `json:"signature"`
		Severity        string   `json:"severity"`
		Claim           string   `json:"claim"`
		Evidence        []string `json:"evidence"`
		SuggestedChange string   `json:"suggested_change"`
		FindingID       *string  `json:"finding_id"`
	} `json:"observations"`
	Notes    map[string]string `json:"notes"`
	Counters struct {
		FindingsTotal     int64   `json:"findings_total"`
		TruePositives     int64   `json:"true_positives"`
		FalsePositives    int64   `json:"false_positives"`
		SeverityMismatch  int64   `json:"severity_mismatch"`
		ObservationsCount int64   `json:"observations_count"`
		RetroCostUSD      float64 `json:"retro_cost_usd"`
		RetroInputTokens  int64   `json:"retro_input_tokens"`
		RetroOutputTokens int64   `json:"retro_output_tokens"`
		Model             string  `json:"model"`
	} `json:"counters"`
}

// RetroResultPost handles POST /api/runs/:id/retrospective.
//
// A second POST for the same run is an UPSERT on UNIQUE (run_id), not a 409:
// the retro Job may retry after a transient failure, and turning a retry
// into a permanent failure would lose the analysis.
func (h *Handler) RetroResultPost(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	// The HMAC anchors on the URL :id: a token minted for Job A cannot post
	// a result for Job B.
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var body retroResultRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}

	obs := make([]store.RetroObservation, 0, len(body.Observations))
	for i, o := range body.Observations {
		if o.Signature == "" || o.Claim == "" || o.SuggestedChange == "" {
			http.Error(w, "observation requires signature, claim and suggested_change", http.StatusBadRequest)
			return
		}
		// Validate the closed vocabularies HERE rather than letting the
		// store reject them mid-transaction. A bad subsystem is a malformed
		// request (400), not a server fault (500), and answering 400 here
		// also means the runner learns its rubric produced a malformed
		// observation instead of seeing an opaque store error.
		if !store.ValidRetroSubsystem(store.RetroSubsystem(o.Subsystem)) {
			http.Error(w, fmt.Sprintf("observation %d: unknown subsystem %q", i, o.Subsystem),
				http.StatusBadRequest)
			return
		}
		if !store.ValidRetroSeverity(store.RetroSeverity(o.Severity)) {
			http.Error(w, fmt.Sprintf("observation %d: unknown severity %q", i, o.Severity),
				http.StatusBadRequest)
			return
		}
		obs = append(obs, store.RetroObservation{
			RunID:           id,
			Subsystem:       store.RetroSubsystem(o.Subsystem),
			Signature:       o.Signature,
			Severity:        store.RetroSeverity(o.Severity),
			Claim:           o.Claim,
			Evidence:        o.Evidence,
			SuggestedChange: o.SuggestedChange,
			FindingID:       o.FindingID,
		})
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	if err := h.store.WriteRetroResult(ctx, id, obs, store.RetroCounters{
		FindingsTotal:     body.Counters.FindingsTotal,
		TruePositives:     body.Counters.TruePositives,
		FalsePositives:    body.Counters.FalsePositives,
		SeverityMismatch:  body.Counters.SeverityMismatch,
		ObservationsCount: int64(len(obs)),
		CostUSD:           body.Counters.RetroCostUSD,
		InputTokens:       body.Counters.RetroInputTokens,
		OutputTokens:      body.Counters.RetroOutputTokens,
		Model:             body.Counters.Model,
		// BOOP-356: the notes carry the scope-gate drop count the alarm
		// reads, so they are persisted rather than dropped.
		Notes: body.Notes,
	}); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			h.logger.Info("retro result: run not yet persisted, runner should retry",
				"run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		if errors.Is(err, store.ErrUnknownRetrospective) {
			http.Error(w, "no retrospective dispatched for this run", http.StatusNotFound)
			return
		}
		h.logger.Warn("write retro result", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}

	h.logger.Info("retro result stored",
		"run", id,
		"observations", len(obs),
		"cost_usd", body.Counters.RetroCostUSD)
	writeJSON(w, http.StatusOK, map[string]any{
		"run_id":               id,
		"observations_written": len(obs),
	})
}

// RetroResultGet handles GET /api/runs/:id/retrospective — the row plus its
// observations. This is what BOOP-352's fetch layer and the admin detail
// view read.
func (h *Handler) RetroResultGet(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()

	row, err := h.store.GetRetrospectiveForRun(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("get retro result", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	obs, err := h.store.ListObservationsForRun(ctx, id)
	if err != nil {
		h.logger.Warn("list retro observations", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if obs == nil {
		obs = []store.RetroObservation{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"retrospective": row,
		"observations":  obs,
	})
}
