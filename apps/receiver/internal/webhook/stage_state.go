package webhook

// Durable workflow stage state (BOOP-370).
//
// The runner's POST endpoints under /api/runs/{id}/ are the
// runner→receiver channel. This pair is the durable-state half of it:
//
//	POST /api/runs/{id}/stage-state
//	     The runner writes the state of a stage after it passes.
//	     Body: {scope, stage, status, attempts}. attempts is
//	     optional — a write that leaves it out keeps the stored
//	     count.
//
//	GET /api/runs/{id}/stage-state
//	     The runner reads the state back when it starts, so a pod
//	     death does not cost the run the stages that already
//	     passed.
//
// Both are gated on the per-Job token (checkJobToken), like every
// other runner endpoint: the id in the URL is the Job name the token
// was minted for.
//
// The GitHub status comment keeps carrying the same state in a
// hidden marker. That marker is the user-visible mirror, not the
// source of truth — see docs/workflow-contract.md, clause C4.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// stageStateRequest is the body of POST /api/runs/{id}/stage-state.
//
// The shape is the status marker's shape: `passed` holds the macro
// stages that passed, `sub` holds the sub-stages that passed keyed by
// their macro stage. The runner writes the whole state after every
// stage passes, so each write carries every stage that has passed so
// far.
//
// attempts is optional and keyed by "stage" for a macro stage and
// "macro/stage" for a sub-stage. A stage the map does not mention
// keeps its stored count — that is what stops a write without a count
// from resetting a stage's retry budget.
type stageStateRequest struct {
	Passed   []string            `json:"passed"`
	Sub      map[string][]string `json:"sub"`
	Attempts map[string]int      `json:"attempts,omitempty"`
	// #1005: the review attempt that produced this state. Omitted by a
	// legacy caller; the receiver then records the event as unbound
	// (attempt 0) instead of refusing the write.
	Attempt int `json:"attempt,omitempty"`
}

// stageStateResponse is the body of GET /api/runs/{id}/stage-state.
type stageStateResponse struct {
	RunID string                `json:"run_id"`
	State []store.RunStageState `json:"state"`
}

// RecordStageState handles POST /api/runs/{id}/stage-state.
//
// The runner posts after every stage passes, so the rows are the
// durable record of "this stage is done". A re-post for the same
// stage is an update, not a duplicate: the runner is at-least-once
// and a retried POST must not double-count anything.
func (h *Handler) RecordStageState(w http.ResponseWriter, r *http.Request) {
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
	var body stageStateRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if body.Attempt < 0 {
		http.Error(w, "attempt must not be negative", http.StatusBadRequest)
		return
	}
	updates := stageStateUpdates(body)
	if err := h.store.UpsertRunStageStatesForAttempt(r.Context(), id, body.Attempt, updates); err != nil {
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, store.ErrUnknownRun) || isForeignKeyError(err) {
			// The run row is written before the Job is created
			// (QUB-101), so this only fires when the runner
			// outran the receiver's write. 202 tells the runner
			// to retry on the next stage transition, the same
			// contract the stage POST uses.
			h.logger.Info("record stage state: run not yet persisted, runner should retry on next stage", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.logger.Warn("record stage state", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// stageStateUpdates turns the wire body into the store's update
// list. The passed stages become 'passed' rows; a stage the map
// names carries its attempt count.
//
// A count for a stage that is not in the passed list is a stage that
// is still in flight: its budget belongs to a stage that has not
// passed yet, and dropping it would reset that budget. Such a stage
// becomes a 'running' row — it is not a passed stage, so the runner
// does not treat it as one.
func stageStateUpdates(body stageStateRequest) []store.StageStateUpdate {
	updates := make([]store.StageStateUpdate, 0, len(body.Passed))
	covered := make(map[string]bool, len(body.Passed))
	for _, stage := range body.Passed {
		if stage == "" {
			continue
		}
		key := stage
		covered[key] = true
		updates = append(updates, store.StageStateUpdate{
			Stage:    stage,
			Status:   store.StageStatePassed,
			Attempts: attemptPtr(body.Attempts, stage),
		})
	}
	for scope, stages := range body.Sub {
		for _, stage := range stages {
			if stage == "" {
				continue
			}
			key := scope + "/" + stage
			covered[key] = true
			updates = append(updates, store.StageStateUpdate{
				Scope:    scope,
				Stage:    stage,
				Status:   store.StageStatePassed,
				Attempts: attemptPtr(body.Attempts, key),
			})
		}
	}
	for key, count := range body.Attempts {
		if covered[key] {
			continue
		}
		scope, stage := splitStageKey(key)
		if stage == "" {
			continue
		}
		attempts := count
		updates = append(updates, store.StageStateUpdate{
			Scope:    scope,
			Stage:    stage,
			Status:   store.StageStateRunning,
			Attempts: &attempts,
		})
	}
	return updates
}

// splitStageKey splits an attempts key into its scope and stage: a
// macro stage is addressed by its bare id, a sub-stage by
// "macro/stage".
func splitStageKey(key string) (string, string) {
	if i := strings.Index(key, "/"); i >= 0 {
		return key[:i], key[i+1:]
	}
	return "", key
}

// attemptPtr returns a pointer to the attempt count for a stage, or
// nil when the body does not report one. nil means "keep the stored
// count" to the store.
func attemptPtr(attempts map[string]int, key string) *int {
	if attempts == nil {
		return nil
	}
	count, ok := attempts[key]
	if !ok {
		return nil
	}
	return &count
}

// GetStageState handles GET /api/runs/{id}/stage-state.
//
// The read the runner makes on start. An empty list is a valid
// answer: a run whose first stage has not passed yet has no rows.
// The response is deliberately not an error for "no rows" — the
// runner treats an empty list and an unreachable store differently,
// and only the latter is a fallback trigger.
func (h *Handler) GetStageState(w http.ResponseWriter, r *http.Request) {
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
	states, err := h.store.ListRunStageState(r.Context(), id)
	if err != nil {
		h.logger.Warn("list stage state", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if states == nil {
		states = []store.RunStageState{}
	}
	writeJSON(w, http.StatusOK, stageStateResponse{RunID: id, State: states})
}
