package webhook

// #1005: immutable review attempt endpoints.
//
//	POST /api/runs/{id}/attempts
//	     Acquire the newest attempt. A running attempt with matching
//	     digests resumes; a running attempt with a changed digest is
//	     marked digest_mismatch and answered 409; a terminal attempt is
//	     followed by a new one. The body is the digests the pod computed:
//	     {input_digest, configuration_digest, code_digest}. input_digest may
//	     be empty before the freeze boundary; the freeze-time call binds it.
//
//	POST /api/runs/{id}/attempts/{attempt}/status
//	     Apply one explicit status transition. Only running -> terminal is
//	     allowed; a terminal attempt never moves again.
//
// Both are gated on the per-Job token like every runner endpoint. An
// attempt for a run the receiver has not persisted yet is 202, the same
// retry contract the stage-state write uses.

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

type acquireAttemptRequest struct {
	InputDigest         string `json:"input_digest,omitempty"`
	ConfigurationDigest string `json:"configuration_digest"`
	CodeDigest          string `json:"code_digest"`
}

type attemptResponse struct {
	RunID               string   `json:"run_id"`
	Attempt             int      `json:"attempt"`
	InputDigest         string   `json:"input_digest"`
	ConfigurationDigest string   `json:"configuration_digest"`
	CodeDigest          string   `json:"code_digest"`
	Status              string   `json:"status"`
	Resumed             bool     `json:"resumed"`
	Mismatch            []string `json:"mismatch,omitempty"`
}

func newAttemptResponse(row store.RunAttempt, resumed bool) attemptResponse {
	return attemptResponse{
		RunID:               row.RunID,
		Attempt:             row.Attempt,
		InputDigest:         row.InputDigest,
		ConfigurationDigest: row.ConfigurationDigest,
		CodeDigest:          row.CodeDigest,
		Status:              row.Status,
		Resumed:             resumed,
	}
}

// AcquireRunAttempt handles POST /api/runs/{id}/attempts.
func (h *Handler) AcquireRunAttempt(w http.ResponseWriter, r *http.Request) {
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
	var body acquireAttemptRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if body.ConfigurationDigest == "" || body.CodeDigest == "" {
		http.Error(w, "configuration_digest and code_digest are required", http.StatusBadRequest)
		return
	}
	if body.InputDigest != "" && !isHexDigest(body.InputDigest) {
		http.Error(w, "input_digest must be 64 lowercase hex characters", http.StatusBadRequest)
		return
	}
	if !isHexDigest(body.ConfigurationDigest) {
		http.Error(w, "configuration_digest must be 64 lowercase hex characters", http.StatusBadRequest)
		return
	}
	row, resumed, err := h.store.AcquireRunAttempt(r.Context(), id, store.AttemptDigests{
		InputDigest:         body.InputDigest,
		ConfigurationDigest: body.ConfigurationDigest,
		CodeDigest:          body.CodeDigest,
	})
	if err != nil {
		switch {
		case errors.Is(err, store.ErrUnknownRun):
			// The receiver writes the run row before the Job starts.
			// 202 tells the runner this acquisition did not land.
			h.logger.Info("acquire attempt: run not yet persisted", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		case errors.Is(err, store.ErrAttemptDigestMismatch):
			resp := newAttemptResponse(row, false)
			resp.Mismatch = attemptMismatchList(body, row)
			writeJSON(w, http.StatusConflict, resp)
			return
		default:
			h.logger.Warn("acquire attempt", "run", id, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
	}
	writeJSON(w, http.StatusOK, newAttemptResponse(row, resumed))
}

func attemptMismatchList(got acquireAttemptRequest, row store.RunAttempt) []string {
	var mismatch []string
	if got.InputDigest != "" && row.InputDigest != "" && got.InputDigest != row.InputDigest {
		mismatch = append(mismatch, "input")
	}
	if got.ConfigurationDigest != row.ConfigurationDigest {
		mismatch = append(mismatch, "configuration")
	}
	if got.CodeDigest != row.CodeDigest {
		mismatch = append(mismatch, "code")
	}
	return mismatch
}

type attemptStatusRequest struct {
	Status string `json:"status"`
}

// UpdateRunAttemptStatus handles POST /api/runs/{id}/attempts/{attempt}/status.
func (h *Handler) UpdateRunAttemptStatus(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	attempt, err := strconv.Atoi(r.PathValue("attempt"))
	if id == "" || err != nil || attempt < 1 {
		http.Error(w, "invalid attempt", http.StatusBadRequest)
		return
	}
	if !h.checkJobToken(r, id) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var body attemptStatusRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	row, err := h.store.TransitionRunAttempt(r.Context(), id, attempt, body.Status)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrUnknownRunAttempt), errors.Is(err, store.ErrUnknownRun):
			http.Error(w, "unknown attempt", http.StatusNotFound)
		case errors.Is(err, store.ErrAttemptTransition):
			http.Error(w, "transition not allowed", http.StatusConflict)
		default:
			http.Error(w, "bad request", http.StatusBadRequest)
		}
		return
	}
	writeJSON(w, http.StatusOK, newAttemptResponse(row, true))
}
