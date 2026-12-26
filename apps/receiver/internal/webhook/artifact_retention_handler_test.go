package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/artifacts"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// #1007: a job token authorizes its own run, not every object key in the
// bucket. Both the index and presign-get routes refuse a key outside the
// run's tenant/owner/repo/job prefix.
func TestBOOP1007_ArtifactRoutesBindKeysToTheRun(t *testing.T) {
	st := storetest.Open(t)
	const runID = "boop-acme-boop-7-abc1234"
	now := time.Now().UTC()
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "abc1234", Status: store.StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	// The index route verifies the PUT object with a HEAD before
	// recording it; the stub holds every key.
	s3srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", "1")
			w.Header().Set("ETag", `"stub"`)
			w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(s3srv.Close)

	h := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		artifactsClient: artifacts.NewFromConfig(artifacts.Config{
			Endpoint:  s3srv.URL,
			AccessKey: "test",
			SecretKey: "test",
			Bucket:    "boop-artifacts",
			Region:    "us-east-1",
		}),
	}

	foreign := "beta/beta-boop/" + runID + "/diff/diff.json"
	own := artifactKey("", "acme", "boop", runID, "diff", "diff.json")

	index := func(key string) int {
		body, _ := json.Marshal(map[string]any{
			"kind": "diff", "key": key, "size_bytes": 1, "sha256": "abc",
		})
		r := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/artifacts/index", bytes.NewReader(body))
		r.SetPathValue("id", runID)
		r.Header.Set("X-BOOP-Runner-Token", boop374Token(t, runID))
		w := httptest.NewRecorder()
		h.IndexArtifact(w, r)
		return w.Code
	}
	if code := index(foreign); code != http.StatusForbidden {
		t.Fatalf("foreign index status = %d, want 403", code)
	}
	if code := index(own); code != http.StatusNoContent {
		t.Fatalf("own index status = %d, want 204", code)
	}

	presign := func(key string) int {
		r := httptest.NewRequest(http.MethodGet, "/api/runs/"+runID+"/artifacts/presign-get?key="+key, nil)
		r.SetPathValue("id", runID)
		r.Header.Set("X-BOOP-Runner-Token", boop374Token(t, runID))
		w := httptest.NewRecorder()
		h.PresignGet(w, r)
		return w.Code
	}
	if code := presign(foreign); code != http.StatusForbidden {
		t.Fatalf("foreign presign-get status = %d, want 403", code)
	}
}
