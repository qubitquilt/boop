package webhook

// BOOP-137: the admin run-logs endpoint end to end. Admin
// session + a terminal run with an uploaded `logs` artifact
// mints a presigned GET; an unknown run and a run without the
// artifact are 404 (never 403 — no run-id probing); a
// still-running run is 409 with the reason field; a logs row
// whose PUT never finished is treated as no artifact.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/artifacts"
	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newAdminRunLogsFixture(t *testing.T) (*httptest.Server, *store.Store, *Handler) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	base := time.Now().UTC().Add(-time.Hour)
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme Corp", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	for _, r := range []store.Run{
		{ID: "boop-acme-done-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1,
			CommitSHA: "aaaaaaa", Status: store.StatusSucceeded, StartedAt: base, TenantID: "acme"},
		{ID: "boop-acme-run-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 2,
			CommitSHA: "bbbbbbb", Status: store.StatusRunning, StartedAt: base, TenantID: "acme"},
		{ID: "boop-acme-nolog-ccccccc", Owner: "acme", Repo: "boop", PRNumber: 3,
			CommitSHA: "ccccccc", Status: store.StatusFailed, StartedAt: base, TenantID: "acme"},
	} {
		if _, err := st.UpsertRun(ctx, r); err != nil {
			t.Fatalf("seed run %s: %v", r.ID, err)
		}
	}
	if err := st.RecordArtifact(ctx, store.Artifact{
		RunID: "boop-acme-done-aaaaaaa", Kind: "logs", S3Key: "acme/boop/boop-acme-done-aaaaaaa/logs/run.jsonl",
		SizeBytes: 2048, SHA256: "feedface", Uploaded: true,
	}); err != nil {
		t.Fatalf("seed logs artifact: %v", err)
	}
	// A registered-but-never-uploaded logs row: the PUT failed.
	if err := st.RecordArtifact(ctx, store.Artifact{
		RunID: "boop-acme-nolog-ccccccc", Kind: "logs", S3Key: "acme/boop/boop-acme-nolog-ccccccc/logs/run.jsonl",
		Uploaded: false,
	}); err != nil {
		t.Fatalf("seed unuploaded logs artifact: %v", err)
	}

	wh := &Handler{
		cfg: Config{
			JobTokenSecret:      "test-job-token-secret",
			RustFSGetTTLSeconds: 300,
		},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		// Presigning is local signing (no network), so an
		// unreachable endpoint is harmless — same trick
		// internal/artifacts' own presign tests use.
		artifactsClient: artifacts.NewFromConfig(artifacts.Config{
			Endpoint:  "unreachable.invalid:9000",
			AccessKey: "test-key",
			SecretKey: "test-secret",
			Bucket:    "boop-artifacts",
			Region:    "us-east-1",
		}),
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/admin/runs/{id}/logs", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunLogs)))
	mux.HandleFunc("GET /api/admin/runs/{id}/logs/raw", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunLogsRaw)))
	mux.HandleFunc("GET /api/admin/runs/{id}/artifacts/{artifactId}/raw", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunArtifactRaw)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st, wh
}

func TestAdminRunLogs_PresignAndConflicts(t *testing.T) {
	srv, _, _ := newAdminRunLogsFixture(t)
	pa := adminRunsFixtureToken(t)

	// Anonymous → 401; member session → 403.
	code, _ := tenantAPIGet(t, srv, "", "/api/admin/runs/boop-acme-done-aaaaaaa/logs")
	if code != http.StatusUnauthorized {
		t.Errorf("anonymous status = %d, want 401", code)
	}
	code, _ = tenantAPIGet(t, srv, memberRunsFixtureToken(t), "/api/admin/runs/boop-acme-done-aaaaaaa/logs")
	if code != http.StatusForbidden {
		t.Errorf("member status = %d, want 403", code)
	}

	// Terminal run with an uploaded logs artifact → 200 with
	// a presigned URL carrying the signature.
	code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-done-aaaaaaa/logs")
	if code != http.StatusOK {
		t.Fatalf("logs status = %d, want 200; body=%s", code, body)
	}
	var got AdminRunLogsResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.RunID != "boop-acme-done-aaaaaaa" {
		t.Errorf("run_id = %q", got.RunID)
	}
	if got.SizeBytes != 2048 || got.SHA256 != "feedface" {
		t.Errorf("identity fields wrong: %+v", got)
	}
	u, err := url.Parse(got.LogsURL)
	if err != nil {
		t.Fatalf("parse logs_url: %v", err)
	}
	if u.Query().Get("X-Amz-Signature") == "" {
		t.Errorf("logs_url is not a signed GET: %s", got.LogsURL)
	}

	// Running run → 409 with the reason field, so the UI
	// switches to the live stream instead of guessing.
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-run-bbbbbbb/logs")
	if code != http.StatusConflict {
		t.Fatalf("running status = %d, want 409; body=%s", code, body)
	}
	var conflict struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal([]byte(body), &conflict); err != nil || conflict.Reason != "run_still_running" {
		t.Errorf("conflict body = %s, want reason run_still_running", body)
	}

	// Terminal run without a logs artifact → 404.
	code, _ = tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-missing-ddddddd/logs")
	if code != http.StatusNotFound {
		t.Errorf("unknown run status = %d, want 404", code)
	}

	// A logs row whose PUT never finished is no artifact —
	// minting a URL for bytes RustFS never received would
	// hand the UI a dead link.
	code, _ = tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-nolog-ccccccc/logs")
	if code != http.StatusNotFound {
		t.Errorf("unuploaded-logs status = %d, want 404", code)
	}
}

// TestAdminRunLogsRaw_Gates covers the same-origin byte route's
// non-download paths. The happy path streams from RustFS and is not
// exercised here (the fixture's endpoint is unreachable); the auth
// boundary and the states that short-circuit before the read are.
func TestAdminRunLogsRaw_Gates(t *testing.T) {
	srv, _, _ := newAdminRunLogsFixture(t)
	pa := adminRunsFixtureToken(t)

	code, _ := tenantAPIGet(t, srv, "", "/api/admin/runs/boop-acme-done-aaaaaaa/logs/raw")
	if code != http.StatusUnauthorized {
		t.Errorf("anonymous status = %d, want 401", code)
	}
	code, _ = tenantAPIGet(t, srv, memberRunsFixtureToken(t), "/api/admin/runs/boop-acme-done-aaaaaaa/logs/raw")
	if code != http.StatusForbidden {
		t.Errorf("member status = %d, want 403", code)
	}
	// Running run → 409 with the same reason shape the JSON route uses.
	code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-run-bbbbbbb/logs/raw")
	if code != http.StatusConflict {
		t.Fatalf("running status = %d, want 409; body=%s", code, body)
	}
	var conflict struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal([]byte(body), &conflict); err != nil || conflict.Reason != "run_still_running" {
		t.Errorf("conflict body = %s, want reason run_still_running", body)
	}
	code, _ = tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-nolog-ccccccc/logs/raw")
	if code != http.StatusNotFound {
		t.Errorf("no-logs status = %d, want 404", code)
	}
	code, _ = tenantAPIGet(t, srv, pa, "/api/admin/runs/does-not-exist/logs/raw")
	if code != http.StatusNotFound {
		t.Errorf("unknown-run status = %d, want 404", code)
	}
}

// TestAdminRunArtifactRaw_Gates covers the artifact byte route's
// input and state handling.
func TestAdminRunArtifactRaw_Gates(t *testing.T) {
	srv, _, _ := newAdminRunLogsFixture(t)
	pa := adminRunsFixtureToken(t)

	code, _ := tenantAPIGet(t, srv, "", "/api/admin/runs/boop-acme-done-aaaaaaa/artifacts/1/raw")
	if code != http.StatusUnauthorized {
		t.Errorf("anonymous status = %d, want 401", code)
	}
	// A non-integer id is a bad param, not a 404.
	code, _ = tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-done-aaaaaaa/artifacts/notanint/raw")
	if code != http.StatusBadRequest {
		t.Errorf("bad-id status = %d, want 400", code)
	}
	// Unknown artifact id on a real run → 404.
	code, _ = tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-done-aaaaaaa/artifacts/999999/raw")
	if code != http.StatusNotFound {
		t.Errorf("unknown-artifact status = %d, want 404", code)
	}
	// Unknown run → 404.
	code, _ = tenantAPIGet(t, srv, pa, "/api/admin/runs/does-not-exist/artifacts/1/raw")
	if code != http.StatusNotFound {
		t.Errorf("unknown-run status = %d, want 404", code)
	}
}

// BOOP-400: an uploaded row whose object is absent is an operator-visible
// store failure, not a silent 404. Both byte routes warn with the run,
// artifact id, and key; the artifact route's unknown-id and never-uploaded
// states warn with their own messages, so every 404 path names itself.
func TestBOOP400_MissingArtifactObjectLogsWarning(t *testing.T) {
	srv, st, wh := newAdminRunLogsFixture(t)
	missingObjects := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `<Error><Code>NoSuchKey</Code></Error>`)
	}))
	t.Cleanup(missingObjects.Close)
	wh.artifactsClient = artifacts.NewFromConfig(artifacts.Config{
		Endpoint: missingObjects.URL, Bucket: "boop-artifacts",
		AccessKey: "k", SecretKey: "s", UseSSL: false,
	})
	var logBuf bytes.Buffer
	wh.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))

	const runID = "boop-acme-done-aaaaaaa"
	// A registered-but-never-uploaded artifact row: the PUT failed.
	if err := st.RecordArtifact(context.Background(), store.Artifact{
		RunID: runID, Kind: "diff", S3Key: runID + "/diff.txt", Uploaded: false,
	}); err != nil {
		t.Fatalf("seed unuploaded artifact: %v", err)
	}
	rows, err := st.ListArtifacts(context.Background(), runID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	var uploaded, unuploaded store.Artifact
	for _, a := range rows {
		if a.Uploaded {
			uploaded = a
		} else {
			unuploaded = a
		}
	}
	if !uploaded.Uploaded || unuploaded.Uploaded || unuploaded.ID == 0 {
		t.Fatalf("fixture rows wrong: uploaded=%+v unuploaded=%+v", uploaded, unuploaded)
	}
	pa := adminRunsFixtureToken(t)

	type logEntry struct {
		Level    string `json:"level"`
		Message  string `json:"msg"`
		Run      string `json:"run"`
		Artifact int64  `json:"artifact"`
		Key      string `json:"key"`
	}
	assertWarning := func(t *testing.T, run, message string, artifactID int64, key string) {
		t.Helper()
		var got logEntry
		if err := json.Unmarshal(logBuf.Bytes(), &got); err != nil {
			t.Fatalf("decode warning %q: %v", logBuf.String(), err)
		}
		if got.Level != "WARN" || got.Message != message || got.Run != run || got.Artifact != artifactID || got.Key != key {
			t.Errorf("warning = %+v, want level WARN, msg %q, run %q, artifact %d, key %q", got, message, run, artifactID, key)
		}
	}
	getNotFound := func(t *testing.T, path string) {
		t.Helper()
		code, body := tenantAPIGet(t, srv, pa, path)
		if code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404; body=%s", code, body)
		}
	}

	t.Run("artifact row absent", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/"+runID+"/artifacts/999999/raw")
		assertWarning(t, runID, "admin run artifact raw row missing", 999999, "")
	})
	t.Run("artifact row never uploaded", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/"+runID+"/artifacts/"+strconv.FormatInt(unuploaded.ID, 10)+"/raw")
		assertWarning(t, runID, "admin run artifact raw upload missing", unuploaded.ID, unuploaded.S3Key)
	})
	t.Run("artifact object absent", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/"+runID+"/artifacts/"+strconv.FormatInt(uploaded.ID, 10)+"/raw")
		assertWarning(t, runID, "admin run artifact raw object missing", uploaded.ID, uploaded.S3Key)
	})
	t.Run("log row unavailable", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/boop-acme-nolog-ccccccc/logs/raw")
		assertWarning(t, "boop-acme-nolog-ccccccc", "admin run logs raw row unavailable", 0, "")
	})
	t.Run("log object absent", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/"+runID+"/logs/raw")
		assertWarning(t, runID, "admin run logs raw object missing", uploaded.ID, uploaded.S3Key)
	})
}
