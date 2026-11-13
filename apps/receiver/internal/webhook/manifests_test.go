package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

const testDigest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func manifestHandler(t *testing.T) (*Handler, *store.Store, string) {
	t.Helper()
	st := storetest.Open(t)
	const runID = "boop-acme-boop-1003-abc1234"
	now := time.Now().UTC()
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: runID, Owner: "acme", Repo: "boop", PRNumber: 1003,
		CommitSHA: "abc1234", Status: store.StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	h := &Handler{cfg: Config{JobTokenSecret: "test-job-token-secret"}, store: st, logger: slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))}
	return h, st, runID
}

func postManifest(t *testing.T, h *Handler, run, path string, body any, token bool) *httptest.ResponseRecorder {
	t.Helper()
	payload, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	r := httptest.NewRequest(http.MethodPost, "/api/runs/"+run+path, bytes.NewReader(payload))
	r.SetPathValue("id", run)
	if token {
		r.Header.Set("X-BOOP-Runner-Token", boop374Token(t, run))
	}
	w := httptest.NewRecorder()
	switch path {
	case "/manifests":
		h.RecordRunManifest(w, r)
	case "/model-calls":
		h.RecordModelCall(w, r)
	case "/tool-calls":
		h.RecordToolCall(w, r)
	}
	return w
}

func TestRunManifestAndLedgerHandlers(t *testing.T) {
	h, st, runID := manifestHandler(t)

	w := postManifest(t, h, runID, "/manifests", map[string]any{
		"kind": "input", "digest": testDigest,
		"key":        "acme/boop/" + runID + "/manifest/input.json",
		"size_bytes": 128, "input_count": 3, "verified": true, "missing": false,
	}, true)
	if w.Code != http.StatusNoContent {
		t.Fatalf("manifest status = %d: %s", w.Code, w.Body.String())
	}
	got, err := st.GetRunManifest(context.Background(), runID, "input")
	if err != nil || got.Digest != testDigest || !got.BlobVerified || got.BlobMissing {
		t.Fatalf("manifest = %+v, %v", got, err)
	}

	// A failed read-back is a stored row with the explicit missing flag.
	w = postManifest(t, h, runID, "/manifests", map[string]any{
		"kind": "configuration", "digest": testDigest,
		"size_bytes": 64, "input_count": 1, "verified": false, "missing": true,
	}, true)
	if w.Code != http.StatusNoContent {
		t.Fatalf("missing manifest status = %d: %s", w.Code, w.Body.String())
	}
	got, err = st.GetRunManifest(context.Background(), runID, "configuration")
	if err != nil || got.BlobVerified || !got.BlobMissing {
		t.Fatalf("missing manifest = %+v, %v", got, err)
	}

	w = postManifest(t, h, runID, "/model-calls", map[string]any{
		"call_id": "walkthrough-1", "stage": "walkthrough", "scope": "sniff",
		"model":            "vendor/model",
		"request_filename": "prompt.json", "response_filename": "response.json",
		"request_sha256": testDigest, "response_sha256": testDigest,
		"request_missing": false, "response_missing": true,
		"input_tokens": 10, "output_tokens": 4, "cost_usd": 0.02,
	}, true)
	if w.Code != http.StatusNoContent {
		t.Fatalf("model call status = %d: %s", w.Code, w.Body.String())
	}
	calls, err := st.ListModelCalls(context.Background(), runID)
	if err != nil || len(calls) != 1 || !calls[0].ResponseMissing || calls[0].CostUSD == nil {
		t.Fatalf("model calls = %+v, %v", calls, err)
	}

	w = postManifest(t, h, runID, "/tool-calls", map[string]any{
		"call_id": "tool-1", "stage": "dispatch", "scope": "sniff",
		"tool": "run_command", "output_filename": "run_command-1.json",
		"args_sha256": testDigest, "output_sha256": testDigest,
		"missing_bytes": true, "exit_code": 1,
	}, true)
	if w.Code != http.StatusNoContent {
		t.Fatalf("tool call status = %d: %s", w.Code, w.Body.String())
	}
	tools, err := st.ListToolCalls(context.Background(), runID)
	if err != nil || len(tools) != 1 || !tools[0].MissingBytes || tools[0].ExitCode == nil {
		t.Fatalf("tool calls = %+v, %v", tools, err)
	}

	// Admin detail exposes the ledgers alongside the existing sections.
	r := httptest.NewRequest(http.MethodGet, "/api/admin/runs/"+runID, nil)
	r.SetPathValue("id", runID)
	aw := httptest.NewRecorder()
	h.AdminRunGet(aw, r)
	if aw.Code != http.StatusOK {
		t.Fatalf("admin get status = %d: %s", aw.Code, aw.Body.String())
	}
	var detail AdminRunWithDiagnostics
	if err := json.Unmarshal(aw.Body.Bytes(), &detail); err != nil {
		t.Fatalf("decode detail: %v", err)
	}
	if len(detail.Manifests) != 2 || len(detail.ModelCalls) != 1 || len(detail.ToolCalls) != 1 {
		t.Fatalf("detail ledgers = %+v %+v %+v", detail.Manifests, detail.ModelCalls, detail.ToolCalls)
	}
}

func TestRunManifestHandlerRejectsInvalidInput(t *testing.T) {
	h, _, runID := manifestHandler(t)
	for _, tc := range []struct {
		name  string
		path  string
		body  map[string]any
		token bool
		want  int
	}{
		{name: "no token", path: "/manifests", body: map[string]any{"kind": "input", "digest": testDigest}, want: http.StatusUnauthorized},
		{name: "bad kind", path: "/manifests", body: map[string]any{"kind": "other", "digest": testDigest}, token: true, want: http.StatusBadRequest},
		{name: "bad digest", path: "/manifests", body: map[string]any{"kind": "input", "digest": "nope"}, token: true, want: http.StatusBadRequest},
		{name: "unsafe key", path: "/manifests", body: map[string]any{"kind": "input", "digest": testDigest, "key": "../x"}, token: true, want: http.StatusBadRequest},
		{name: "model no call id", path: "/model-calls", body: map[string]any{"stage": "x", "request_sha256": testDigest, "response_sha256": testDigest}, token: true, want: http.StatusBadRequest},
		{name: "model bad digest", path: "/model-calls", body: map[string]any{"call_id": "c", "stage": "x", "request_sha256": "nope", "response_sha256": testDigest}, token: true, want: http.StatusBadRequest},
		{name: "tool no tool", path: "/tool-calls", body: map[string]any{"call_id": "c", "stage": "x", "args_sha256": testDigest, "output_sha256": testDigest}, token: true, want: http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if w := postManifest(t, h, runID, tc.path, tc.body, tc.token); w.Code != tc.want {
				t.Fatalf("status = %d, want %d: %s", w.Code, tc.want, w.Body.String())
			}
		})
	}
}
