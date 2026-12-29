package webhook

// Runner telemetry POST endpoints (RF-007 split; file
// renamed off the old dashboard* name by BOOP-45).
//
// Runner-only POST handlers. Every endpoint gates on the
// per-Job token via checkJobToken (jobtoken.go). Each
// handler also handles the "run not yet persisted" race
// (QUB-101 / EH-001 / EH-002) by returning 202 — the
// runner's postWithRetry retries on the next stage
// transition so a fast-starting run lands the eventual
// cost / status row.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// WorkflowNotifier wakes a parked durable review workflow when the
// runner posts a terminal status (BOOP-527).
//
// *workflow.Orchestrator satisfies it; unit tests inject a recording
// fake. It is nil when BOOP_ORCHESTRATOR_DBOS is off.
type WorkflowNotifier interface {
	NotifyRunTerminal(ctx context.Context, workflowID, runID string, status store.RunStatus) error
}

// SetWorkflowNotifier attaches the durable orchestrator's completion
// bridge to the handler (BOOP-527). Called once at boot from
// cmd/receiver/main.go after attachOrchestrator succeeds, before the
// HTTP server starts.
func (h *Handler) SetWorkflowNotifier(n WorkflowNotifier) {
	h.workflowNotifier = n
}

// telemetryPayloadShape is the value-free shape of a runner telemetry
// POST, logged on every telemetry-class 4xx/5xx (#1129). It carries
// presence/emptiness flags and counts only — no token numbers, model
// ids, or error_body text — so a rejection is diagnosable from
// receiver logs without leaking upstream response text. Decoded=false
// means the request was rejected before its JSON body was read.
type telemetryPayloadShape struct {
	Decoded     bool
	ModelEmpty  bool
	HasError    bool
	LensRows    int
	EmptyLenses int
	EmptyModels int
	StageEmpty  bool
}

func (s telemetryPayloadShape) LogValue() slog.Value {
	if !s.Decoded {
		return slog.GroupValue(slog.Bool("decoded", false))
	}
	return slog.GroupValue(
		slog.Bool("decoded", true),
		slog.Bool("model_empty", s.ModelEmpty),
		slog.Bool("has_error", s.HasError),
		slog.Int("lens_rows", s.LensRows),
		slog.Int("empty_lenses", s.EmptyLenses),
		slog.Int("empty_models", s.EmptyModels),
		slog.Bool("stage_empty", s.StageEmpty),
	)
}

// telemetryReject logs every non-2xx from a runner telemetry POST
// with the run id, endpoint, status, reason, and payload shape, then
// writes the HTTP error (#1129). The 400 branches used to return
// http.Error with no log line at all, so a run whose experts all
// failed lost its cost/error telemetry without an operator-visible
// cause. Every 4xx/5xx branch in the handlers below routes through
// this one function.
func (h *Handler) telemetryReject(w http.ResponseWriter, r *http.Request, status int, reason string, shape telemetryPayloadShape, err error) {
	attrs := []any{
		"run", r.PathValue("id"),
		"endpoint", r.URL.Path,
		"status", status,
		"reason", reason,
		"payload", shape,
	}
	if err != nil {
		attrs = append(attrs, "err", err)
	}
	if h.logger != nil {
		h.logger.Warn("telemetry ingestion rejected", attrs...)
	}
	// #872: every rejected runner telemetry POST lands here (#1129's log
	// line), so the 4xx/5xx rate is counted at one closed funnel with
	// bounded endpoint and status-class labels.
	h.CounterAccess().IncTelemetryReject(telemetryMetricEndpoint(r.URL.Path), metricStatusClass(status))
	http.Error(w, reason, status)
}

// telemetryRequest is the body of POST /api/runs/:id/telemetry.
// Field names mirror the runner's OpenRouter SDK telemetry
// shape so the runner's JSON unmarshals into this struct
// without a hand-written adapter.
//
// QUB-105: every new field the runner forwards is optional on
// the wire (the runner's pre-QUB-105 contract did not include
// them). Optional-with-pointer is the convention so a partial
// payload (older runner, network truncation) does not silently
// land zero where the SDK actually reported a value. The
// store's INSERT OR REPLACE fills the SQL DEFAULT for the
// absent scalar fields; the nullable TEXT / INTEGER columns
// stay NULL when the runner did not forward them.
type telemetryRequest struct {
	Model               string  `json:"model"`
	Provider            string  `json:"provider,omitempty"`
	InputTokens         int64   `json:"input_tokens"`
	OutputTokens        int64   `json:"output_tokens"`
	TotalTokens         int64   `json:"total_tokens"`
	ReasoningTokens     int64   `json:"reasoning_tokens"`
	CacheReadTokens     int64   `json:"cache_read_tokens"`
	CacheWriteTokens    int64   `json:"cache_write_tokens"`
	CostUSD             float64 `json:"cost_usd"`
	CostPromptUSD       float64 `json:"cost_prompt_usd"`
	CostCompletionUSD   float64 `json:"cost_completion_usd"`
	CostUpstreamUSD     float64 `json:"cost_upstream_usd"`
	IsByok              bool    `json:"is_byok"`
	ServerToolCallsExec int64   `json:"server_tool_calls_executed"`
	ServerToolCallsReq  int64   `json:"server_tool_calls_requested"`
	RequestID           *string `json:"request_id,omitempty"`
	DurationMS          *int64  `json:"duration_ms,omitempty"`
	StepCount           int     `json:"step_count"`
	Error               *string `json:"error,omitempty"`
	ErrorStatusCode     *int64  `json:"error_status_code,omitempty"`
	ErrorContentType    *string `json:"error_content_type,omitempty"`
	ErrorBody           *string `json:"error_body,omitempty"`
}

// RecordTelemetry handles POST /api/runs/:id/telemetry. The
// runner posts once at the end of a review with the accumulated
// token usage and cost. We REPLACE any existing row (a re-run
// or re-delivery of the same run should land on the same row).
//
// Auth: the per-Job token (checkJobToken) — the run id in the
// URL is the Job name the token was minted for.
func (h *Handler) RecordTelemetry(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		h.telemetryReject(w, r, http.StatusServiceUnavailable, "data layer disabled", telemetryPayloadShape{}, nil)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		h.telemetryReject(w, r, http.StatusBadRequest, "missing run id", telemetryPayloadShape{}, nil)
		return
	}
	// BOOP-13: per-Job token gate. The id is the K8s Job
	// name the runner reports back; the token was minted
	// for that exact jobName at submitJob time. A leaked
	// token from one Job cannot impersonate another.
	if !h.checkJobToken(r, id) {
		h.telemetryReject(w, r, http.StatusUnauthorized, "unauthorized", telemetryPayloadShape{}, nil)
		return
	}
	var body telemetryRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		// An oversize body is not malformed JSON; "bad json" sends
		// the caller looking at the wrong thing. The ceiling is
		// 64 KiB — say so, and say how to fix it.
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			h.telemetryReject(w, r, http.StatusRequestEntityTooLarge, "telemetry payload too large (max 64 KiB)", telemetryPayloadShape{}, err)
			return
		}
		h.telemetryReject(w, r, http.StatusBadRequest, "bad json", telemetryPayloadShape{}, err)
		return
	}
	shape := telemetryPayloadShape{
		Decoded:    true,
		ModelEmpty: body.Model == "",
		HasError:   body.Error != nil && *body.Error != "",
	}
	// #1129: the empty-model 400 is preserved (the accept-vs-reject
	// policy is a maintainer decision), but it now logs the run,
	// endpoint, reason, and payload shape instead of dropping the
	// failed-call telemetry silently.
	if body.Model == "" {
		h.telemetryReject(w, r, http.StatusBadRequest, "model is required", shape, nil)
		return
	}
	if err := h.store.RecordTelemetry(r.Context(), store.Telemetry{
		RunID:               id,
		Model:               body.Model,
		Provider:            body.Provider,
		InputTokens:         body.InputTokens,
		OutputTokens:        body.OutputTokens,
		TotalTokens:         body.TotalTokens,
		ReasoningTokens:     body.ReasoningTokens,
		CacheReadTokens:     body.CacheReadTokens,
		CacheWriteTokens:    body.CacheWriteTokens,
		CostUSD:             body.CostUSD,
		CostPromptUSD:       body.CostPromptUSD,
		CostCompletionUSD:   body.CostCompletionUSD,
		CostUpstreamUSD:     body.CostUpstreamUSD,
		IsByok:              body.IsByok,
		ServerToolCallsExec: body.ServerToolCallsExec,
		ServerToolCallsReq:  body.ServerToolCallsReq,
		RequestID:           body.RequestID,
		DurationMS:          body.DurationMS,
		StepCount:           body.StepCount,
		Error:               body.Error,
		ErrorStatusCode:     body.ErrorStatusCode,
		ErrorContentType:    body.ErrorContentType,
		ErrorBody:           body.ErrorBody,
	}); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			// QUB-101: the store's default path is now to
			// INSERT OR IGNORE a placeholder run row, so this
			// branch only fires if a caller asked for the old
			// strict behaviour. Match RecordStatus's 202 so
			// the runner does not treat this as a hard
			// failure.
			h.logger.Info("record telemetry: unknown run, runner should retry on next stage", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.telemetryReject(w, r, http.StatusInternalServerError, "store error", shape, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// statusRequest is the body of POST /api/runs/:id/status. The
// runner posts one of these at each stage transition so the
// "live runs" panel can show the current stage
// without polling K8s.
type statusRequest struct {
	Stage      string     `json:"stage"`
	EndedAt    *time.Time `json:"ended_at,omitempty"`
	DurationMS *int64     `json:"duration_ms,omitempty"`
	Error      string     `json:"error,omitempty"`
	// BOOP-303: the PR's head at the end of the run, when it differs
	// from the SHA this run checked out. The receiver records it as a
	// pending coalesced review so a push that arrived mid-run (or whose
	// webhook was missed) is reviewed next.
	LatestHeadSHA string `json:"latest_head_sha,omitempty"`
}

// RecordStatus handles POST /api/runs/:id/status. The runner
// posts at each stage so the live view does not
// have to poll K8s (the Job is GC'd 1h after finish, so a
// read that lands later than that would see nothing
// without this row).
//
// Auth is the same X-BOOP-Runner-Token shared with telemetry.
func (h *Handler) RecordStatus(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		h.telemetryReject(w, r, http.StatusServiceUnavailable, "data layer disabled", telemetryPayloadShape{}, nil)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		h.telemetryReject(w, r, http.StatusBadRequest, "missing run id", telemetryPayloadShape{}, nil)
		return
	}
	// BOOP-13: per-Job token gate. The id is the K8s Job
	// name the runner reports back; the token was minted
	// for that exact jobName at submitJob time. A leaked
	// token from one Job cannot impersonate another.
	if !h.checkJobToken(r, id) {
		h.telemetryReject(w, r, http.StatusUnauthorized, "unauthorized", telemetryPayloadShape{}, nil)
		return
	}
	var body statusRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		// An oversize body is not malformed JSON; "bad json" sends
		// the caller looking at the wrong thing.
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			h.telemetryReject(w, r, http.StatusRequestEntityTooLarge, "status payload too large (max 64 KiB)", telemetryPayloadShape{}, err)
			return
		}
		h.telemetryReject(w, r, http.StatusBadRequest, "bad json", telemetryPayloadShape{}, err)
		return
	}
	shape := telemetryPayloadShape{
		Decoded:    true,
		HasError:   body.Error != "",
		StageEmpty: body.Stage == "",
	}
	st, ok := parseRunStage(body.Stage)
	if !ok {
		h.telemetryReject(w, r, http.StatusBadRequest, "invalid stage", shape, nil)
		return
	}
	// #872: only count a distinct terminal transition in the SLO
	// counters. A retried terminal POST is absorbed by UpdateRunStatus's
	// regression guard, so read the prior status first to keep retries
	// from inflating the success-rate denominator. A failed lookup fails
	// closed (no optimistic count).
	terminalTransition := false
	if st == store.StatusSucceeded || st == store.StatusFailed {
		if prior, perr := h.store.GetRun(r.Context(), id); perr == nil {
			terminalTransition = prior.Status != store.StatusSucceeded &&
				prior.Status != store.StatusFailed && prior.Status != store.StatusCanceled
		}
	}
	// The receiver's clock is authoritative for the run's end, the
	// same rule the stage rows follow. The runner posts the terminal
	// stage without ended_at, so without this stamp a runner-finalised
	// run keeps ended_at NULL forever: the reconciler's backfill only
	// runs while the row is still "running" and is a no-op once the
	// runner has written the terminal status. The UI then reads a
	// completed run as "not ended / no duration".
	endedAt := body.EndedAt
	if endedAt == nil && (st == store.StatusSucceeded || st == store.StatusFailed) {
		now := time.Now().UTC()
		endedAt = &now
	}
	run, err := h.store.UpdateRunStatus(r.Context(), id, st, endedAt, body.DurationMS, body.Error)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			// Runner started before the receiver committed
			// the row. The runner will retry on the next
			// stage transition. Return 202 so the runner
			// doesn't treat this as a hard failure.
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.telemetryReject(w, r, http.StatusInternalServerError, "store error", shape, err)
		return
	}
	// Outcome counter (succeeded / failed). The "running"
	// outcome is too noisy to count (one per stage
	// transition); only the terminal outcomes increment.
	if st == store.StatusSucceeded || st == store.StatusFailed {
		// #1005: a terminal run status finishes the running review
		// attempt. A digest-mismatch attempt is already terminal, so
		// finishing "latest running" leaves it as the refusal it was.
		attemptStatus := store.RunAttemptFailed
		if st == store.StatusSucceeded {
			attemptStatus = store.RunAttemptPassed
		}
		if err := h.store.FinishLatestRunAttempt(r.Context(), id, attemptStatus); err != nil {
			h.logger.Warn("finish review attempt", "run", id, "err", err)
		}
		h.CounterAccess().IncRun("orchestrator", string(st))
		if terminalTransition && run.Status == st {
			h.CounterAccess().IncReviewTerminal(run.TenantID, st == store.StatusSucceeded)
			if st == store.StatusFailed && isDeadlineExceededError(body.Error) {
				h.CounterAccess().IncRunDeadlineExceeded()
			}
		}
		// BOOP-303: fold the runner's end-of-run head observation into
		// the pending row before waking the workflow or dispatching the
		// follow-up, so a mid-run push observed by the runner is
		// captured before reconcile runs.
		h.recordPendingHead(r.Context(), id, body.LatestHeadSHA)
		// BOOP-527: wake the parked durable review workflow on terminal
		// status. Empty workflow_id (pre-Phase-1 or non-DBOS runs) and
		// unknown/completed workflows are logged no-ops so the runner's
		// terminal POST still returns 204.
		if h.workflowNotifier != nil {
			if run.WorkflowID == "" {
				h.logger.Info("record status: run has no workflow_id, skipping workflow wake",
					"run", id, "status", st)
			} else if err := h.workflowNotifier.NotifyRunTerminal(r.Context(), run.WorkflowID, id, st); err != nil {
				h.logger.Warn("record status: workflow wake failed, treating as no-op",
					"run", id, "workflow_id", run.WorkflowID, "status", st, "err", err)
			} else {
				h.logger.Info("record status: woke review workflow",
					"run", id, "workflow_id", run.WorkflowID, "status", st)
			}
		} else if h.cfg.OrchestratorDBOS {
			h.logger.Warn("record status: durable orchestrator enabled without workflow notifier",
				"run", id, "workflow_id", run.WorkflowID, "status", st)
		}
		// BOOP-527: when BOOP_ORCHESTRATOR_DBOS=1 the workflow's
		// reconcile step owns pending-row cleanup and follow-up; keep
		// dispatchPendingReview off the HTTP path.
		if !h.cfg.OrchestratorDBOS {
			h.dispatchPendingReview(r.Context(), id)
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// parseRunStage maps the runner's stage name to a RunStatus.
// The runner's stages (auth, clone, review, done, failed) are
// the receiver's existing StatusAuth/Clone/Review/Done/Failed
// constants, but they live in different packages; this map is
// the only place the cross-package translation lives so adding
// a new stage means editing one map.
func parseRunStage(s string) (store.RunStatus, bool) {
	switch strings.ToLower(s) {
	case "running":
		return store.StatusRunning, true
	case "succeeded", "done":
		return store.StatusSucceeded, true
	case "failed":
		return store.StatusFailed, true
	}
	return "", false
}

// stageRequest is the body of POST /api/runs/:id/stages.
// The runner POSTs at each stage transition; the receiver
// stamps the row with the server's clock so the waterfall
// is on one clock across all stages (Phase 2's load-bearing
// correctness rule).
//
// The runner MAY send client_started_at; it is intentionally
// ignored. The only thing the runner contributes is the stage
// name, the meta blob, and the "this is the end of the stage"
// signal (ended=true). The receiver's clock is authoritative
// for both started_at and ended_at.
type stageRequest struct {
	Stage string `json:"stage"`
	// BOOP-372: the scope, the outcome, and the attempt count. The
	// scope is empty for a macro stage and names the macro stage
	// for a sub-stage. The status is the stage's outcome
	// ('running', 'passed', 'failed', 'retrying'); 'unknown' leaves
	// the stored status alone.
	Scope    string `json:"scope,omitempty"`
	Status   string `json:"status,omitempty"`
	Attempts int    `json:"attempts,omitempty"`
	Ended    bool   `json:"ended,omitempty"`
	Meta     string `json:"meta,omitempty"`
}

// RecordStage handles POST /api/runs/:id/stages. The runner
// fires this at every stage transition; the receiver
// stamps the row with its own clock so the
// waterfall is consistent across stages that span pods
// (hmac_verify runs in the receiver, pod_schedule runs in
// the K8s API, comment_post runs in the runner — they all
// need to be on the same wall clock for the bars to line
// up).
//
// Auth is the same X-BOOP-Runner-Token shared with the
// other runner endpoints.
func (h *Handler) RecordStage(w http.ResponseWriter, r *http.Request) {
	shape := telemetryPayloadShape{}
	if h.store == nil {
		h.telemetryReject(w, r, http.StatusServiceUnavailable, "data layer disabled", shape, nil)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		h.telemetryReject(w, r, http.StatusBadRequest, "missing run id", shape, nil)
		return
	}
	// BOOP-13: per-Job token gate. The id is the K8s Job
	// name the runner reports back; the token was minted
	// for that exact jobName at submitJob time. A leaked
	// token from one Job cannot impersonate another.
	if !h.checkJobToken(r, id) {
		h.telemetryReject(w, r, http.StatusUnauthorized, "unauthorized", shape, nil)
		return
	}
	var body stageRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		// An oversize body is not malformed JSON; "bad json" sends
		// the caller looking at the wrong thing.
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			h.telemetryReject(w, r, http.StatusRequestEntityTooLarge, "stage payload too large (max 64 KiB)", shape, err)
			return
		}
		h.telemetryReject(w, r, http.StatusBadRequest, "bad json", shape, err)
		return
	}
	shape = telemetryPayloadShape{Decoded: true, StageEmpty: body.Stage == ""}
	if body.Stage == "" {
		h.telemetryReject(w, r, http.StatusBadRequest, "stage is required", shape, nil)
		return
	}
	now := time.Now().UTC()
	stage := store.RunStage{
		RunID:     id,
		Scope:     body.Scope,
		Stage:     body.Stage,
		StartedAt: now,
	}
	if body.Status != "" {
		// The vocabulary is closed. A status outside it is a bad
		// request, not a store failure: the CHECK constraint would
		// reject it with a 500 and the runner would retry a write
		// that can never land.
		switch body.Status {
		case "unknown", "running", "passed", "failed", "retrying":
			stage.Status = body.Status
		default:
			h.telemetryReject(w, r, http.StatusBadRequest, "status must be unknown, running, passed, failed, or retrying", shape, nil)
			return
		}
	}
	stage.Attempts = body.Attempts
	if body.Ended {
		// QUB-113 / EH-003: do NOT stamp duration_ms.
		// The previous shape set dur := int64(0) and
		// passed it through, which the SQL
		// ON CONFLICT clause happily wrote over the
		// real duration (0 is non-null, so
		// COALESCE(excluded, existing) takes 0). The
		// UI's durMS() falls back to
		// EndedAt - StartedAt when DurationMS is nil,
		// so the bar's real length renders correctly.
		// EH-001: a not-yet-persisted run triggers a
		// FK violation (run_stages.run_id REFERENCES
		// runs.id). The runner's postWithRetry
		// retries 5xx once, then drops the call —
		// the waterfall silently loses the start
		// POST. Return 202 here so the runner treats
		// it like RecordStatus / RecordHeartbeat
		// (a transient "run not visible yet" that the
		// next stage transition retries).
		stage.EndedAt = &now
	}
	if _, err := h.store.UpsertRunStage(r.Context(), stage); err != nil {
		if errors.Is(err, sql.ErrNoRows) || isForeignKeyError(err) {
			h.logger.Info("record stage: run not yet persisted, runner should retry on next stage", "run", id, "stage", body.Stage)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.telemetryReject(w, r, http.StatusInternalServerError, "store error", shape, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// RecordHeartbeat handles POST /api/runs/:id/heartbeat.
// The runner posts every 30s while a review is in flight;
// the receiver updates runs.last_heartbeat_at to now (its
// own clock) and the stuck-runs panel reads the gap. A
// 2-minute gap with status=running = "stuck".
//
// Auth is the same X-BOOP-Runner-Token.
//
// 202 (run not yet persisted) is returned for a run the
// receiver hasn't seen yet — the runner will retry on the
// next tick. 204 on success.
func (h *Handler) RecordHeartbeat(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		h.telemetryReject(w, r, http.StatusServiceUnavailable, "data layer disabled", telemetryPayloadShape{}, nil)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		h.telemetryReject(w, r, http.StatusBadRequest, "missing run id", telemetryPayloadShape{}, nil)
		return
	}
	// BOOP-13: per-Job token gate. The id is the K8s Job
	// name the runner reports back; the token was minted
	// for that exact jobName at submitJob time. A leaked
	// token from one Job cannot impersonate another.
	if !h.checkJobToken(r, id) {
		h.telemetryReject(w, r, http.StatusUnauthorized, "unauthorized", telemetryPayloadShape{}, nil)
		return
	}
	if err := h.store.TouchRunHeartbeat(r.Context(), id); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.telemetryReject(w, r, http.StatusInternalServerError, "store error", telemetryPayloadShape{}, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// lensTelemetryRequest is the body of POST
// /api/runs/:id/lens_telemetry. The runner posts an array
// of per-lens rollups at the end of a run; the receiver
// records each row with the server's clock for started_at
// consistency.
//
// The Lens field is the lens name (security, deep, style,
// etc.); Model/Provider mirror the aggregate telemetry's
// shape so the web UIs can render one row per lens
// without joining. Tokens and CostUSD are this lens's
// contribution; the aggregate telemetry row stores the
// total.
type lensTelemetryRequest struct {
	Lens string `json:"lens"`
	// BOOP-372: the stage the row belongs to. Empty means the run
	// as a whole, which is how a row looked before the stage scope
	// existed.
	Stage            string  `json:"stage,omitempty"`
	Model            string  `json:"model,omitempty"`
	Provider         string  `json:"provider,omitempty"`
	InputTokens      int64   `json:"input_tokens"`
	OutputTokens     int64   `json:"output_tokens"`
	ReasoningTokens  int64   `json:"reasoning_tokens"`
	CacheReadTokens  int64   `json:"cache_read_tokens"`
	CacheWriteTokens int64   `json:"cache_write_tokens"`
	CostUSD          float64 `json:"cost_usd"`
	StepCount        int     `json:"step_count"`
}

// lensTelemetryBatchRequest is the body of POST
// /api/runs/:id/lens_telemetry. The runner accumulates per-
// lens rollups across the run and posts them as a single
// batch at end-of-run. The array is replaced atomically
// (DELETE + INSERT) so a re-run lands on the same shape
// the client expects.
type lensTelemetryBatchRequest struct {
	Lenses []lensTelemetryRequest `json:"lenses"`
}

// RecordLensTelemetry handles POST /api/runs/:id/lens_telemetry.
// The runner parses `lens: <name>` markers from the
// orchestrator's output and POSTs one row per lens. The
// receiver REPLACES the per-lens rows for the run so a
// re-run / re-delivery lands on the same shape the
// client expects.
//
// Auth is the same X-BOOP-Runner-Token.
func (h *Handler) RecordLensTelemetry(w http.ResponseWriter, r *http.Request) {
	shape := telemetryPayloadShape{}
	if h.store == nil {
		h.telemetryReject(w, r, http.StatusServiceUnavailable, "data layer disabled", shape, nil)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		h.telemetryReject(w, r, http.StatusBadRequest, "missing run id", shape, nil)
		return
	}
	// BOOP-13: per-Job token gate. The id is the K8s Job
	// name the runner reports back; the token was minted
	// for that exact jobName at submitJob time. A leaked
	// token from one Job cannot impersonate another.
	if !h.checkJobToken(r, id) {
		h.telemetryReject(w, r, http.StatusUnauthorized, "unauthorized", shape, nil)
		return
	}
	var body lensTelemetryBatchRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		// An oversize body is not malformed JSON; "bad json" sends
		// the caller looking at the wrong thing.
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			h.telemetryReject(w, r, http.StatusRequestEntityTooLarge, "lens telemetry payload too large (max 64 KiB)", shape, err)
			return
		}
		h.telemetryReject(w, r, http.StatusBadRequest, "bad json", shape, err)
		return
	}
	shape.Decoded = true
	shape.LensRows = len(body.Lenses)
	rows := make([]store.LensTelemetry, 0, len(body.Lenses))
	for _, l := range body.Lenses {
		if l.Model == "" {
			shape.EmptyModels++
		}
		if l.Lens == "" {
			shape.EmptyLenses++
			h.telemetryReject(w, r, http.StatusBadRequest, "lens is required", shape, nil)
			return
		}
		rows = append(rows, store.LensTelemetry{
			RunID:            id,
			Lens:             l.Lens,
			Stage:            l.Stage,
			Model:            l.Model,
			Provider:         l.Provider,
			InputTokens:      l.InputTokens,
			OutputTokens:     l.OutputTokens,
			ReasoningTokens:  l.ReasoningTokens,
			CacheReadTokens:  l.CacheReadTokens,
			CacheWriteTokens: l.CacheWriteTokens,
			CostUSD:          l.CostUSD,
			StepCount:        l.StepCount,
		})
	}
	if err := h.store.ReplaceLensTelemetry(r.Context(), id, rows); err != nil {
		// EH-002: a not-yet-persisted run triggers a FK
		// violation (lens_telemetry.run_id REFERENCES
		// runs.id). Mirror RecordStage / RecordStatus's
		// 202 fallback so the runner's retry loop
		// catches up on the next stage transition
		// instead of losing the cost row. Without this,
		// a fast-starting run loses the entire
		// per-lens rollup (the 5xx-then-drop chain in
		// postWithRetry is silent in operator logs).
		if errors.Is(err, sql.ErrNoRows) || isForeignKeyError(err) {
			h.logger.Info("record lens telemetry: run not yet persisted, runner should retry on next stage", "run", id)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		h.telemetryReject(w, r, http.StatusInternalServerError, "store error", shape, err)
		return
	}
	// Counter increments for cost + run outcome. The
	// per-lens cost row is what the "by
	// lens" view reads; today the outcome (succeeded /
	// failed) is set by the next status POST, not
	// here, so we only increment cost.
	for _, l := range rows {
		h.CounterAccess().AddCost(l.Lens, l.CostUSD)
	}
	w.WriteHeader(http.StatusNoContent)
}

// isDeadlineExceededError reports whether a terminal Job condition
// message or runner error names an active-deadline kill (K8s
// DeadlineExceeded, BOOP-455). Used only to classify a counter — it
// never enters a label.
func isDeadlineExceededError(msg string) bool {
	return strings.Contains(msg, "DeadlineExceeded") ||
		strings.Contains(strings.ToLower(msg), "deadline exceeded")
}

// isForeignKeyError reports whether err is a foreign-key
// violation — the "run not yet persisted" race (QUB-101)
// the 202 path absorbs. Postgres reports SQLSTATE 23503
// (foreign_key_violation); the SQLite-era
// "FOREIGN KEY constraint failed" substring stays as a
// defensive fallback (BOOP-47).
func isForeignKeyError(err error) bool {
	if err == nil {
		return false
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code == "23503"
	}
	return strings.Contains(err.Error(), "FOREIGN KEY constraint failed")
}

// runStatsRequest is the body of POST /api/runs/:id/stats
// (BOOP-134). Field names mirror the store's run_stats
// columns so the runner's JSON decodes without an adapter.
// Every figure is optional — a measurement the runner could
// not take stays absent, never zero. Unknown fields are
// rejected (DisallowUnknownFields) so a runner/receiver
// schema drift surfaces as a 400 naming the field, not a
// silently dropped column.
type runStatsRequest struct {
	RepoSizeBytes        *int64  `json:"repo_size_bytes,omitempty"`
	FileCount            *int64  `json:"file_count,omitempty"`
	DiffFiles            *int64  `json:"diff_files,omitempty"`
	DiffInsertions       *int64  `json:"diff_insertions,omitempty"`
	DiffDeletions        *int64  `json:"diff_deletions,omitempty"`
	CodeGraphInitialized bool    `json:"codegraph_initialized"`
	CodeGraphFiles       *int64  `json:"codegraph_files,omitempty"`
	CodeGraphNodes       *int64  `json:"codegraph_nodes,omitempty"`
	CodeGraphEdges       *int64  `json:"codegraph_edges,omitempty"`
	CodeGraphDBBytes     *int64  `json:"codegraph_db_bytes,omitempty"`
	CodeGraphIndexMS     *int64  `json:"codegraph_index_ms,omitempty"`
	CodeGraphError       *string `json:"codegraph_error,omitempty"`
	// ReviewDepth is the depth tier the run was reviewed at
	// (BOOP-329): base | plus | apex. Absent = the runner
	// never reported one.
	ReviewDepth *string `json:"review_depth,omitempty"`
}

// RecordRunStats handles POST /api/runs/:id/stats (BOOP-134).
// One best-effort POST at end-of-run, alongside the telemetry
// flush. Unlike telemetry there is no 202 retry contract: the
// run row exists before the Job is submitted (webhook
// UpsertRun), so an unknown run is a 404, not a race. The
// upsert is idempotent — a re-run of the same job name
// re-records onto the same row.
func (h *Handler) RecordRunStats(w http.ResponseWriter, r *http.Request) {
	shape := telemetryPayloadShape{}
	if h.store == nil {
		h.telemetryReject(w, r, http.StatusServiceUnavailable, "data layer disabled", shape, nil)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		h.telemetryReject(w, r, http.StatusBadRequest, "missing run id", shape, nil)
		return
	}
	// BOOP-13: per-Job token gate. The id is the K8s Job
	// name the runner reports back; the token was minted
	// for that exact jobName at submitJob time. A leaked
	// token from one Job cannot impersonate another.
	if !h.checkJobToken(r, id) {
		h.telemetryReject(w, r, http.StatusUnauthorized, "unauthorized", shape, nil)
		return
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16))
	dec.DisallowUnknownFields()
	var body runStatsRequest
	if err := dec.Decode(&body); err != nil {
		// An oversize body is not malformed JSON; "bad json" sends
		// the caller looking at the wrong thing.
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			h.telemetryReject(w, r, http.StatusRequestEntityTooLarge, "stats payload too large (max 64 KiB)", shape, err)
			return
		}
		h.telemetryReject(w, r, http.StatusBadRequest, "bad json", shape, err)
		return
	}
	shape = telemetryPayloadShape{Decoded: true}
	// Non-negative integers only: a negative figure is a
	// runner bug, and storing it would poison every median
	// the system page computes. 400 names the field, first
	// offender in a fixed order.
	for _, nv := range []struct {
		name  string
		value *int64
	}{
		{"repo_size_bytes", body.RepoSizeBytes},
		{"file_count", body.FileCount},
		{"diff_files", body.DiffFiles},
		{"diff_insertions", body.DiffInsertions},
		{"diff_deletions", body.DiffDeletions},
		{"codegraph_files", body.CodeGraphFiles},
		{"codegraph_nodes", body.CodeGraphNodes},
		{"codegraph_edges", body.CodeGraphEdges},
		{"codegraph_db_bytes", body.CodeGraphDBBytes},
		{"codegraph_index_ms", body.CodeGraphIndexMS},
	} {
		if nv.value != nil && *nv.value < 0 {
			h.telemetryReject(w, r, http.StatusBadRequest, nv.name+" must be non-negative", shape, nil)
			return
		}
	}
	// BOOP-329: the depth is a closed vocabulary. An unknown
	// value is a runner bug, and 400 names it rather than
	// storing a tier the pricing ladder cannot read.
	if body.ReviewDepth != nil {
		switch store.ReviewDepth(*body.ReviewDepth) {
		case store.ReviewDepthBase, store.ReviewDepthPlus, store.ReviewDepthApex:
		default:
			h.telemetryReject(w, r, http.StatusBadRequest, "review_depth must be base, plus or apex", shape, nil)
			return
		}
	}
	if _, err := h.store.GetRun(r.Context(), id); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			// Run rows pre-exist the Job, so this is not
			// the telemetry fast-start race — an unknown
			// run here is a bad id (or a pruned run), and
			// 404 says so instead of inviting a retry.
			h.telemetryReject(w, r, http.StatusNotFound, "run not found", shape, nil)
			return
		}
		h.telemetryReject(w, r, http.StatusInternalServerError, "store error", shape, err)
		return
	}
	if _, err := h.store.UpsertRunStats(r.Context(), store.RunStats{
		RunID:                id,
		RepoSizeBytes:        body.RepoSizeBytes,
		FileCount:            body.FileCount,
		DiffFiles:            body.DiffFiles,
		DiffInsertions:       body.DiffInsertions,
		DiffDeletions:        body.DiffDeletions,
		CodeGraphInitialized: body.CodeGraphInitialized,
		CodeGraphFiles:       body.CodeGraphFiles,
		CodeGraphNodes:       body.CodeGraphNodes,
		CodeGraphEdges:       body.CodeGraphEdges,
		CodeGraphDBBytes:     body.CodeGraphDBBytes,
		CodeGraphIndexMS:     body.CodeGraphIndexMS,
		CodeGraphError:       stringPtrValue(body.CodeGraphError),
		ReviewDepth:          body.ReviewDepth,
	}); err != nil {
		h.telemetryReject(w, r, http.StatusInternalServerError, "store error", shape, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// stringPtrValue dereferences an optional string for the store
// layer's plain-string fields (empty string = absent).
func stringPtrValue(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
