package webhook

// BOOP-400: every 404 path on the admin byte routes names itself in
// the log. An id that names no artifact row, a row whose PUT never
// finished, and an uploaded row whose object the store does not have
// each warn with the ids an operator needs — and the states stay
// distinguishable from one another.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/artifacts"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

func TestBOOP400_ByteRoute404Warns(t *testing.T) {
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
	// A terminal run with no artifact rows at all: the run never
	// reached the persisting stage.
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: "boop-acme-bare-eeeeeee", Owner: "acme", Repo: "boop", PRNumber: 4,
		CommitSHA: "eeeeeee", Status: store.StatusFailed,
		StartedAt: time.Now().UTC().Add(-time.Hour), TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed run without artifacts: %v", err)
	}
	// A registered-but-never-uploaded artifact row: the PUT failed.
	if err := st.RecordArtifact(context.Background(), store.Artifact{
		RunID: runID, Kind: "diff", S3Key: runID + "/diff.txt", Uploaded: false,
	}); err != nil {
		t.Fatalf("seed unuploaded artifact: %v", err)
	}
	// A terminal run whose only artifact row is an uploaded non-logs
	// kind: the Kind filter must keep the logs route off another
	// kind's bytes.
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: "boop-acme-diff-fffffff", Owner: "acme", Repo: "boop", PRNumber: 5,
		CommitSHA: "fffffff", Status: store.StatusFailed,
		StartedAt: time.Now().UTC().Add(-time.Hour), TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed diff-only run: %v", err)
	}
	if err := st.RecordArtifact(context.Background(), store.Artifact{
		RunID: "boop-acme-diff-fffffff", Kind: "diff", S3Key: "boop-acme-diff-fffffff/diff.txt", Uploaded: true,
	}); err != nil {
		t.Fatalf("seed diff-only artifact: %v", err)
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
	// The fixture's failed run carries one registered-but-never-
	// uploaded logs row — the logs route's own row never uploaded
	// state.
	nologRows, err := st.ListArtifacts(context.Background(), "boop-acme-nolog-ccccccc")
	if err != nil {
		t.Fatalf("list nolog artifacts: %v", err)
	}
	if len(nologRows) != 1 || nologRows[0].Uploaded {
		t.Fatalf("nolog rows wrong: %+v", nologRows)
	}
	nologRow := nologRows[0]
	pa := adminRunsFixtureToken(t)

	type logEntry struct {
		Level    string `json:"level"`
		Message  string `json:"msg"`
		Run      string `json:"run"`
		Artifact int64  `json:"artifact"`
		Key      string `json:"key"`
		Bucket   string `json:"bucket"`
	}
	assertWarning := func(t *testing.T, run, message string, artifactID int64, key, bucket string) {
		t.Helper()
		var got logEntry
		if err := json.Unmarshal(logBuf.Bytes(), &got); err != nil {
			t.Fatalf("decode warning %q: %v", logBuf.String(), err)
		}
		if got.Level != "WARN" || got.Message != message || got.Run != run || got.Artifact != artifactID || got.Key != key || got.Bucket != bucket {
			t.Errorf("warning = %+v, want level WARN, msg %q, run %q, artifact %d, key %q, bucket %q", got, message, run, artifactID, key, bucket)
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
		assertWarning(t, runID, "admin run artifact raw row missing", 999999, "", "")
	})
	t.Run("artifact row never uploaded", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/"+runID+"/artifacts/"+strconv.FormatInt(unuploaded.ID, 10)+"/raw")
		assertWarning(t, runID, "admin run artifact raw row never uploaded", unuploaded.ID, unuploaded.S3Key, "")
	})
	t.Run("artifact object absent", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/"+runID+"/artifacts/"+strconv.FormatInt(uploaded.ID, 10)+"/raw")
		assertWarning(t, runID, "admin run artifact raw object missing", uploaded.ID, uploaded.S3Key, "boop-artifacts")
	})
	t.Run("log row missing", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/boop-acme-bare-eeeeeee/logs/raw")
		assertWarning(t, "boop-acme-bare-eeeeeee", "admin run logs raw row missing", 0, "", "")
	})
	t.Run("log row never uploaded", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/boop-acme-nolog-ccccccc/logs/raw")
		assertWarning(t, "boop-acme-nolog-ccccccc", "admin run logs raw row never uploaded", nologRow.ID, nologRow.S3Key, "")
	})
	t.Run("log object absent", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/"+runID+"/logs/raw")
		assertWarning(t, runID, "admin run logs raw object missing", uploaded.ID, uploaded.S3Key, "boop-artifacts")
	})
	t.Run("logs route skips non-logs rows", func(t *testing.T) {
		logBuf.Reset()
		getNotFound(t, "/api/admin/runs/boop-acme-diff-fffffff/logs/raw")
		assertWarning(t, "boop-acme-diff-fffffff", "admin run logs raw row missing", 0, "", "")
		// The presign route stays silent for the same state: same
		// 404, no warn — the byte route carries the log line.
		logBuf.Reset()
		code, _ := tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-diff-fffffff/logs")
		if code != http.StatusNotFound {
			t.Errorf("presign status = %d, want 404", code)
		}
		if logBuf.Len() != 0 {
			t.Errorf("presign route logged %q, want silence", logBuf.String())
		}
	})
}
