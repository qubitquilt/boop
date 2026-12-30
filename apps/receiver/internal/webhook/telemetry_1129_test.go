package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"math"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// telemetryLogRecords parses the JSON log lines emitted during a
// request so a test can assert on the structured fields an operator
// actually sees.
func telemetryLogRecords(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if line == "" {
			continue
		}
		var rec map[string]any
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("parse log line %q: %v", line, err)
		}
		out = append(out, rec)
	}
	return out
}

func findTelemetryRejection(t *testing.T, buf *bytes.Buffer, status int, reason string) map[string]any {
	t.Helper()
	for _, rec := range telemetryLogRecords(t, buf) {
		if rec["msg"] != "telemetry ingestion rejected" {
			continue
		}
		// slog's JSON handler writes numbers as float64 when decoded
		// into map[string]any; that decoding detail stays in this helper.
		if rec["status"] == float64(status) && rec["reason"] == reason {
			return rec
		}
	}
	t.Fatalf("no telemetry rejection log for status %d / reason %q; logs: %s", status, reason, buf.String())
	return nil
}

// #1129: reproduce the #377 degraded-run telemetry 400 against a
// local receiver. A run whose experts all failed sends model:""
// with its error context; the receiver still rejects it (the
// accept-vs-reject policy is a maintainer decision), but the
// rejection now names the run, endpoint, reason, and payload shape
// instead of dropping the error telemetry silently.
func TestTelemetryEmptyModelRejectionLogsReasonAndShape(t *testing.T) {
	h := newTestHandlerWithStore(t)
	var logs bytes.Buffer
	h.logger = slog.New(slog.NewJSONHandler(&logs, nil))
	ctx := context.Background()
	const runID = "boop-qubitquilt-boop-377-d50aaf0"
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID: runID, Owner: "qubitquilt", Repo: "boop", PRNumber: 377,
		CommitSHA: "d50aaf0", Status: store.StatusFailed, StartedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	// The placeholder-shaped payload telemetryFromUsage sends when
	// every expert call failed: empty model, zero usage, error set.
	body := `{
		"model": "",
		"provider": "",
		"input_tokens": 0,
		"output_tokens": 0,
		"cost_usd": 0,
		"step_count": 3,
		"error": "all expert calls failed",
		"error_status_code": 401,
		"error_body": "SECRET_UPSTREAM_TEXT"
	}`
	rr := doRunnerRequest(t, h, "POST", "/api/runs/"+runID+"/telemetry", body, runID)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (empty-model policy undecided); body = %s", rr.Code, rr.Body.String())
	}
	if !strings.Contains(rr.Body.String(), "model is required") {
		t.Fatalf("body = %q, want the named reason", rr.Body.String())
	}
	rec := findTelemetryRejection(t, &logs, 400, "model is required")
	if rec["run"] != runID {
		t.Errorf("run = %v, want %q", rec["run"], runID)
	}
	if rec["endpoint"] != "/api/runs/"+runID+"/telemetry" {
		t.Errorf("endpoint = %v", rec["endpoint"])
	}
	payload, ok := rec["payload"].(map[string]any)
	if !ok {
		t.Fatalf("payload = %T, want a shape object; logs: %s", rec["payload"], logs.String())
	}
	if payload["model_empty"] != true {
		t.Errorf("model_empty = %v, want true", payload["model_empty"])
	}
	if payload["has_error"] != true {
		t.Errorf("has_error = %v, want true", payload["has_error"])
	}
	if payload["decoded"] != true {
		t.Errorf("decoded = %v, want true", payload["decoded"])
	}
	if strings.Contains(logs.String(), "SECRET_UPSTREAM_TEXT") {
		t.Error("rejection log must not carry payload values (error_body)")
	}
}

// #1129: every telemetry-class 4xx logs the run, endpoint, reason,
// and payload shape — including the silent 400 branches (bad json,
// missing lens name) and 401 auth.
func TestTelemetryRejectionsLogReasonAndShape(t *testing.T) {
	cases := []struct {
		name        string
		path        string
		body        string
		headers     map[string]string
		status      int
		reason      string
		wantPayload map[string]any
	}{
		{
			name:   "telemetry bad json",
			path:   "/api/runs/boop-a-b-1-aaaaaaa/telemetry",
			body:   `{not json`,
			status: 400,
			reason: "bad json",
			wantPayload: map[string]any{
				"decoded": false,
			},
		},
		{
			name:   "lens telemetry empty lens",
			path:   "/api/runs/boop-a-b-1-aaaaaaa/lens_telemetry",
			body:   `{"lenses":[{"lens":"security","model":"m"},{"lens":"","model":""}]}`,
			status: 400,
			reason: "lens is required",
			wantPayload: map[string]any{
				"decoded":      true,
				"lens_rows":    float64(2),
				"empty_lenses": float64(1),
				"empty_models": float64(1),
			},
		},
		{
			name:    "unauthorized",
			path:    "/api/runs/boop-a-b-1-aaaaaaa/telemetry",
			body:    `{"model":"x"}`,
			headers: map[string]string{"X-BOOP-Runner-Token": "wrong"},
			status:  401,
			reason:  "unauthorized",
			wantPayload: map[string]any{
				"decoded": false,
			},
		},
		{
			name:   "stages invalid status",
			path:   "/api/runs/boop-a-b-1-aaaaaaa/stages",
			body:   `{"stage":"review","status":"bogus"}`,
			status: 400,
			reason: "status must be unknown, running, passed, failed, or retrying",
			wantPayload: map[string]any{
				"decoded":     true,
				"stage_empty": false,
			},
		},
		{
			name:   "stats negative field",
			path:   "/api/runs/boop-a-b-1-aaaaaaa/stats",
			body:   `{"repo_size_bytes":-1}`,
			status: 400,
			reason: "repo_size_bytes must be non-negative",
			wantPayload: map[string]any{
				"decoded": true,
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newTestHandlerWithStore(t)
			var logs bytes.Buffer
			h.logger = slog.New(slog.NewJSONHandler(&logs, nil))
			tok := runnerTokenFor(t, h, "boop-a-b-1-aaaaaaa")
			headers := map[string]string{"X-BOOP-Runner-Token": tok}
			for k, v := range tc.headers {
				headers[k] = v
			}
			rr := doRequest(t, h, "POST", tc.path, tc.body, headers)
			if rr.Code != tc.status {
				t.Fatalf("status = %d, want %d; body = %s", rr.Code, tc.status, rr.Body.String())
			}
			rec := findTelemetryRejection(t, &logs, tc.status, tc.reason)
			if rec["run"] != "boop-a-b-1-aaaaaaa" {
				t.Errorf("run = %v", rec["run"])
			}
			if rec["endpoint"] != tc.path {
				t.Errorf("endpoint = %v, want %q", rec["endpoint"], tc.path)
			}
			payload, ok := rec["payload"].(map[string]any)
			if !ok {
				t.Fatalf("payload = %T, want an object", rec["payload"])
			}
			for k, want := range tc.wantPayload {
				if payload[k] != want {
					t.Errorf("payload[%q] = %v, want %v", k, payload[k], want)
				}
			}
		})
	}
}

// #1129 / #377: the runner's end-of-run batch can carry two rows
// with the same (lens, stage) — decisionLensRow emits no stage, so
// repeated `decisions:<name>` rows collide on
// lens_telemetry_run_id_lens_stage_key (SQLSTATE 23505). The store
// now upserts with additive cost/tokens/step_count so a duplicate
// POST lands 204 and the lens totals reconcile with aggregate
// telemetry.
func TestRecordLensTelemetry_DuplicatePostUpserts(t *testing.T) {
	h := newTestHandlerWithStore(t)
	ctx := context.Background()
	const runID = "boop-a-b-1-aaaaaaa"
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID: runID, Owner: "a", Repo: "b", PRNumber: 1,
		CommitSHA: "aaaaaaa", Status: store.StatusSucceeded, StartedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	body := `{"lenses":[
		{"lens":"decisions:verdict","model":"typesafe/jev-1.13","provider":"openrouter","input_tokens":100,"output_tokens":20,"cost_usd":0.01,"step_count":1},
		{"lens":"decisions:verdict","model":"typesafe/jev-1.14","provider":"openrouter","input_tokens":200,"output_tokens":40,"reasoning_tokens":5,"cache_read_tokens":30,"cache_write_tokens":7,"cost_usd":0.02,"step_count":2},
		{"lens":"decisions:verdict","stage":"dispatch","model":"typesafe/jev","cost_usd":0.03,"step_count":3},
		{"lens":"security","model":"openrouter/x","cost_usd":0.04,"step_count":1}
	]}`
	// First delivery and exact replay must both land 204; the batch
	// replace deletes the run's rows before insert, so a replay does
	// not double the run's totals.
	for i := 0; i < 2; i++ {
		rr := doRunnerRequest(t, h, "POST", "/api/runs/"+runID+"/lens_telemetry", body, runID)
		if rr.Code != http.StatusNoContent {
			t.Fatalf("delivery %d: status = %d, body = %s", i+1, rr.Code, rr.Body.String())
		}
	}
	lenses, err := h.store.ListLensTelemetry(ctx, runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(lenses) != 3 {
		t.Fatalf("lenses = %d, want 3 (unique (lens, stage) rows); got %+v", len(lenses), lenses)
	}
	byKey := map[string]store.LensTelemetry{}
	for _, l := range lenses {
		byKey[l.Lens+"|"+l.Stage] = l
	}
	dup := byKey["decisions:verdict|"]
	if dup.Model != "typesafe/jev-1.14" || math.Abs(dup.CostUSD-0.03) > 1e-9 ||
		dup.StepCount != 3 || dup.InputTokens != 300 || dup.OutputTokens != 60 ||
		dup.ReasoningTokens != 5 || dup.CacheReadTokens != 30 || dup.CacheWriteTokens != 7 {
		t.Errorf("decisions:verdict (stage '') = %+v, want summed ($0.03, 3 steps, 300/60/5/30/7 tokens, model typesafe/jev-1.14)", dup)
	}
	if math.Abs(byKey["decisions:verdict|dispatch"].CostUSD-0.03) > 1e-9 ||
		byKey["decisions:verdict|dispatch"].StepCount != 3 ||
		math.Abs(byKey["security|"].CostUSD-0.04) > 1e-9 {
		t.Errorf("distinct rows lost: %+v", byKey)
	}
	// A second batch with fresh colliding rows replaces the run's
	// rows cleanly: the first-delivery rows vanish because the batch
	// replace DELETEs the run's rows before insert, not because of
	// the upsert (which only sums colliding rows inside this batch).
	replay := `{"lenses":[
		{"lens":"decisions:verdict","model":"typesafe/jev-1.13","input_tokens":10,"cost_usd":0.05,"step_count":1},
		{"lens":"decisions:verdict","model":"typesafe/jev-1.14","input_tokens":20,"cost_usd":0.06,"step_count":2}
	]}`
	rr := doRunnerRequest(t, h, "POST", "/api/runs/"+runID+"/lens_telemetry", replay, runID)
	if rr.Code != http.StatusNoContent {
		t.Fatalf("replay: status = %d, body = %s", rr.Code, rr.Body.String())
	}
	lenses, err = h.store.ListLensTelemetry(ctx, runID)
	if err != nil {
		t.Fatalf("list after replay: %v", err)
	}
	if len(lenses) != 1 || math.Abs(lenses[0].CostUSD-0.11) > 1e-9 ||
		lenses[0].StepCount != 3 || lenses[0].InputTokens != 30 || lenses[0].Model != "typesafe/jev-1.14" {
		t.Fatalf("after replay: got %+v, want one decisions:verdict row at $0.11, 3 steps, 30 input tokens", lenses)
	}
}

// #1677: an oversize runner telemetry POST (>64 KiB) must be rejected as 413
// with a reason that names the enforced size, not 400 "bad json". A table
// covers all five decode branches so a wrong status or a mismatched reason in
// one of them cannot hide behind the telemetry endpoint alone. Every rejection
// log stays value-free: no raw stage or oversize payload text.
func TestTelemetryOversizeBodyRejectedAs413(t *testing.T) {
	filler := strings.Repeat("x", 70000)
	cases := []struct {
		name   string
		path   string
		body   string
		reason string
	}{
		{
			name:   "telemetry",
			path:   "/telemetry",
			body:   `{"model":"test","error":"` + filler + `"}`,
			reason: "telemetry payload too large (max 64 KiB)",
		},
		{
			name:   "status",
			path:   "/status",
			body:   `{"stage":"review","error":"` + filler + `"}`,
			reason: "status payload too large (max 64 KiB)",
		},
		{
			name:   "stages",
			path:   "/stages",
			body:   `{"stage":"` + filler + `"}`,
			reason: "stage payload too large (max 64 KiB)",
		},
		{
			name:   "lens_telemetry",
			path:   "/lens_telemetry",
			body:   `{"lenses":[{"lens":"security","model":"` + filler + `"}]}`,
			reason: "lens telemetry payload too large (max 64 KiB)",
		},
		{
			name:   "stats",
			path:   "/stats",
			body:   `{"codegraph_error":"` + filler + `"}`,
			reason: "stats payload too large (max 64 KiB)",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if len(tc.body) <= telemetryMaxBodyBytes {
				t.Fatalf("test body size %d must exceed %d", len(tc.body), telemetryMaxBodyBytes)
			}
			h := newTestHandlerWithStore(t)
			var logs bytes.Buffer
			h.logger = slog.New(slog.NewJSONHandler(&logs, nil))
			ctx := context.Background()
			const runID = "boop-qubitquilt-boop-1677-OversizeBody"
			if _, err := h.store.UpsertRun(ctx, store.Run{
				ID: runID, Owner: "qubitquilt", Repo: "boop", PRNumber: 1677,
				CommitSHA: "oversizetest", Status: store.StatusRunning, StartedAt: time.Now().UTC(),
			}); err != nil {
				t.Fatalf("seed: %v", err)
			}
			rr := doRunnerRequest(t, h, "POST", "/api/runs/"+runID+tc.path, tc.body, runID)
			if rr.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("status = %d, want 413; body = %s", rr.Code, rr.Body.String())
			}
			if !strings.Contains(rr.Body.String(), tc.reason) {
				t.Fatalf("body = %q, want reason %q", rr.Body.String(), tc.reason)
			}
			rec := findTelemetryRejection(t, &logs, http.StatusRequestEntityTooLarge, tc.reason)
			if rec["run"] != runID {
				t.Errorf("run = %v, want %q", rec["run"], runID)
			}
			if rec["endpoint"] != "/api/runs/"+runID+tc.path {
				t.Errorf("endpoint = %v, want %q", rec["endpoint"], "/api/runs/"+runID+tc.path)
			}
			payload, ok := rec["payload"].(map[string]any)
			if !ok {
				t.Fatalf("payload = %T, want a shape object; logs: %s", rec["payload"], logs.String())
			}
			if payload["decoded"] != false {
				t.Errorf("decoded = %v, want false", payload["decoded"])
			}
			if _, hasStage := payload["stage"]; hasStage {
				t.Error("payload must not contain raw stage string")
			}
			if _, hasStageEmpty := payload["stage_empty"]; hasStageEmpty {
				t.Error("payload must not contain stage_empty when decoded=false")
			}
			if strings.Contains(logs.String(), filler) {
				t.Error("rejection log must not carry oversize payload values")
			}
		})
	}
}

// #1677: the 202 "run not yet persisted" retry path in RecordStage also
// logs a runner-supplied stage; it must not echo that value verbatim.
func TestRecordStageRetryLogValueFree(t *testing.T) {
	h := newTestHandlerWithStore(t)
	var logs bytes.Buffer
	h.logger = slog.New(slog.NewJSONHandler(&logs, nil))
	const runID = "boop-qubitquilt-boop-1677-StageRetry"
	const marker = "SECRET_RUNNER_STAGE_MARKER"
	rr := doRunnerRequest(t, h, "POST", "/api/runs/"+runID+"/stages", `{"stage":"`+marker+`"}`, runID)
	if rr.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body = %s", rr.Code, rr.Body.String())
	}
	if strings.Contains(logs.String(), marker) {
		t.Errorf("retry log must not carry raw stage; logs: %s", logs.String())
	}
}
