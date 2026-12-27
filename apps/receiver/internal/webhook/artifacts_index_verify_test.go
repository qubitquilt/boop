package webhook

// Regression: an uploaded=true artifacts row used to be recorded on
// the runner's claim alone. When the PUT bytes were not visible in
// the receiver's bucket view (lost PUT, or upload and read landing
// on different backends), the row lied — the run detail showed
// LOGS·1 uploaded while the raw route 404'd with "no logs artifact".
// The index route now verifies the object before recording:
// a definitive miss answers 502 with no row, a failed verification
// answers 503 with no row, and only a present object records.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/artifacts"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// s3HeadStub answers HEAD (the verify Stat) per mode: "present"
// 200, "missing" 404 NoSuchKey, "error" 500.
func s3HeadStub(t *testing.T, mode string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode {
		case "present":
			w.Header().Set("Content-Length", "1")
			w.Header().Set("ETag", `"stub"`)
			w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
			w.WriteHeader(http.StatusOK)
		case "error":
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `<Error><Code>InternalError</Code></Error>`)
		default: // missing
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `<Error><Code>NoSuchKey</Code></Error>`)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func newIndexVerifyHandler(t *testing.T, endpoint string, logBuf *bytes.Buffer) (*Handler, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	const runID = "boop-acme-boop-7-abc1234"
	now := time.Now().UTC()
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "abc1234", Status: store.StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	h := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(logBuf, nil)),
		artifactsClient: artifacts.NewFromConfig(artifacts.Config{
			Endpoint:  endpoint,
			AccessKey: "test",
			SecretKey: "test",
			Bucket:    "boop-artifacts",
			Region:    "us-east-1",
		}),
	}
	return h, st
}

func postIndex(t *testing.T, h *Handler, runID, key string) *httptest.ResponseRecorder {
	t.Helper()
	body, _ := json.Marshal(map[string]any{
		"kind": "logs", "key": key, "size_bytes": 42, "sha256": "abc",
	})
	r := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/artifacts/index", bytes.NewReader(body))
	r.SetPathValue("id", runID)
	r.Header.Set("X-BOOP-Runner-Token", boop374Token(t, runID))
	w := httptest.NewRecorder()
	h.IndexArtifact(w, r)
	return w
}

func TestArtifactIndex_ObjectMissingAfterUpload_RecordsNoRow(t *testing.T) {
	var logBuf bytes.Buffer
	h, st := newIndexVerifyHandler(t, s3HeadStub(t, "missing").URL, &logBuf)
	const runID = "boop-acme-boop-7-abc1234"
	key := artifactKey("", "acme", "boop", runID, "logs", "run.jsonl")

	w := postIndex(t, h, runID, key)
	if w.Code != http.StatusBadGateway {
		t.Fatalf("index status = %d, want 502; body=%s", w.Code, w.Body.String())
	}
	rows, err := st.ListArtifacts(context.Background(), runID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(rows) != 0 {
		t.Fatalf("rows recorded for a missing object: %+v, want none", rows)
	}
	if !strings.Contains(logBuf.String(), "artifact index object missing after upload") ||
		!strings.Contains(logBuf.String(), `"bucket":"boop-artifacts"`) ||
		!strings.Contains(logBuf.String(), `"key":"`+key+`"`) {
		t.Errorf("missing-object warn = %s, want run/kind/key/bucket fields", logBuf.String())
	}
}

func TestArtifactIndex_VerifyError_RecordsNoRow(t *testing.T) {
	var logBuf bytes.Buffer
	h, st := newIndexVerifyHandler(t, s3HeadStub(t, "error").URL, &logBuf)
	const runID = "boop-acme-boop-7-abc1234"
	key := artifactKey("", "acme", "boop", runID, "logs", "run.jsonl")

	w := postIndex(t, h, runID, key)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("index status = %d, want 503; body=%s", w.Code, w.Body.String())
	}
	rows, err := st.ListArtifacts(context.Background(), runID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(rows) != 0 {
		t.Fatalf("rows recorded on failed verification: %+v, want none", rows)
	}
	if !strings.Contains(logBuf.String(), "artifact index verify") {
		t.Errorf("verify warn = %s", logBuf.String())
	}
}

func TestArtifactIndex_ObjectPresent_RecordsUploadedRow(t *testing.T) {
	var logBuf bytes.Buffer
	h, st := newIndexVerifyHandler(t, s3HeadStub(t, "present").URL, &logBuf)
	const runID = "boop-acme-boop-7-abc1234"
	key := artifactKey("", "acme", "boop", runID, "logs", "run.jsonl")

	w := postIndex(t, h, runID, key)
	if w.Code != http.StatusNoContent {
		t.Fatalf("index status = %d, want 204; body=%s", w.Code, w.Body.String())
	}
	rows, err := st.ListArtifacts(context.Background(), runID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(rows) != 1 || !rows[0].Uploaded || rows[0].S3Key != key {
		t.Fatalf("rows = %+v, want one uploaded row for %q", rows, key)
	}
}

// The presign route used to mint a URL for an uploaded row whose
// object was gone — a dead link indistinguishable from a working
// one until the browser fetch failed. A definitive Stat miss now
// answers the same 404 as a missing row.
func TestAdminRunLogs_Presign_ObjectMissing_NoDeadURL(t *testing.T) {
	srv, _, wh := newAdminRunLogsFixture(t)
	wh.artifactsClient = artifacts.NewFromConfig(artifacts.Config{
		Endpoint: s3HeadStub(t, "missing").URL, Bucket: "boop-artifacts",
		AccessKey: "k", SecretKey: "s", UseSSL: false,
	})
	var logBuf bytes.Buffer
	wh.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
	pa := adminRunsFixtureToken(t)

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-done-aaaaaaa/logs")
	if code != http.StatusNotFound {
		t.Fatalf("presign status = %d, want 404 for a missing object; body=%s", code, body)
	}
	if !strings.Contains(logBuf.String(), "admin run logs presign object missing") ||
		!strings.Contains(logBuf.String(), `"bucket":"boop-artifacts"`) {
		t.Errorf("presign missing warn = %s", logBuf.String())
	}
}

// The presign route's happy path: uploaded row + HEAD 200 →
// 200 with a signed URL. Mirrors the index route's present
// control (TestArtifactIndex_ObjectPresent_RecordsUploadedRow);
// without it, a mutation returning 404/503 on (exists, nil)
// passes every other presign test via the err fallback.
func TestAdminRunLogs_Presign_ObjectPresent_MintsURL(t *testing.T) {
	srv, _, wh := newAdminRunLogsFixture(t)
	wh.artifactsClient = artifacts.NewFromConfig(artifacts.Config{
		Endpoint: s3HeadStub(t, "present").URL, Bucket: "boop-artifacts",
		AccessKey: "k", SecretKey: "s", UseSSL: false, Region: "us-east-1",
	})
	pa := adminRunsFixtureToken(t)

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-done-aaaaaaa/logs")
	if code != http.StatusOK {
		t.Fatalf("presign status = %d, want 200 for a present object; body=%s", code, body)
	}
	var got AdminRunLogsResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	u, err := url.Parse(got.LogsURL)
	if err != nil {
		t.Fatalf("parse logs_url: %v", err)
	}
	if u.Query().Get("X-Amz-Signature") == "" {
		t.Errorf("logs_url is not a signed GET: %s", got.LogsURL)
	}
}
