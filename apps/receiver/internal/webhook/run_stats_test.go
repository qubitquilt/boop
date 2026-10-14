package webhook

// BOOP-134: the stats POST's wire behavior — job-token gate,
// 404 for an unknown run (no 202: run rows pre-exist), 400 on
// negatives and unknown fields, idempotent double POST — and
// the admin detail surfacing the stored row.

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func TestRecordRunStats_GateAndValidation(t *testing.T) {
	h := newTestHandlerWithStore(t)
	ctx := context.Background()
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID: "boop-a-b-1-aaaaaaa", Owner: "a", Repo: "b", PRNumber: 1,
		CommitSHA: "aaaaaaa", Status: store.StatusSucceeded, StartedAt: time.Now(),
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	_ = runnerTokenFor(t, h, "boop-a-b-1-aaaaaaa")

	// No / wrong token → 401.
	rr := doRunnerRequest(t, h, "POST", "/api/runs/boop-a-b-1-aaaaaaa/stats", `{}`, "wrong-job")
	if rr.Code != http.StatusUnauthorized {
		t.Errorf("wrong-token status = %d, want 401", rr.Code)
	}

	// Unknown run → 404 (rows pre-exist the Job; this is not
	// the telemetry fast-start race).
	rr = doRunnerRequest(t, h, "POST", "/api/runs/boop-a-b-9-zzzzzzz/stats", `{}`, "boop-a-b-9-zzzzzzz")
	if rr.Code != http.StatusNotFound {
		t.Errorf("unknown-run status = %d, want 404", rr.Code)
	}

	// A negative figure → 400 naming the field.
	rr = doRunnerRequest(t, h, "POST", "/api/runs/boop-a-b-1-aaaaaaa/stats",
		`{"file_count": -1}`, "boop-a-b-1-aaaaaaa")
	if rr.Code != http.StatusBadRequest {
		t.Errorf("negative status = %d, want 400; body=%s", rr.Code, rr.Body.String())
	}

	// An unknown field → 400 (schema drift surfaces, never
	// silently drops).
	rr = doRunnerRequest(t, h, "POST", "/api/runs/boop-a-b-1-aaaaaaa/stats",
		`{"repo_size_bytes": 10, "nonsense": 1}`, "boop-a-b-1-aaaaaaa")
	if rr.Code != http.StatusBadRequest {
		t.Errorf("unknown-field status = %d, want 400", rr.Code)
	}

	// Happy path → 204, row stored with NULL for what the
	// runner never reported.
	rr = doRunnerRequest(t, h, "POST", "/api/runs/boop-a-b-1-aaaaaaa/stats",
		`{"repo_size_bytes": 12345, "file_count": 495, "codegraph_initialized": true,
		  "codegraph_files": 495, "codegraph_index_ms": 4600}`,
		"boop-a-b-1-aaaaaaa")
	if rr.Code != http.StatusNoContent {
		t.Fatalf("happy status = %d, want 204; body=%s", rr.Code, rr.Body.String())
	}
	stats, err := h.store.GetRunStats(ctx, "boop-a-b-1-aaaaaaa")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if stats.RepoSizeBytes == nil || *stats.RepoSizeBytes != 12345 {
		t.Errorf("repo_size_bytes = %v", stats.RepoSizeBytes)
	}
	if stats.DiffFiles != nil {
		t.Errorf("diff_files = %v, want NULL (not reported)", stats.DiffFiles)
	}

	// Double POST is idempotent: same row updated, not a
	// second one, recorded_at moves.
	rr = doRunnerRequest(t, h, "POST", "/api/runs/boop-a-b-1-aaaaaaa/stats",
		`{"repo_size_bytes": 13000}`, "boop-a-b-1-aaaaaaa")
	if rr.Code != http.StatusNoContent {
		t.Fatalf("re-post status = %d, want 204", rr.Code)
	}
	stats2, err := h.store.GetRunStats(ctx, "boop-a-b-1-aaaaaaa")
	if err != nil {
		t.Fatalf("get 2: %v", err)
	}
	if stats2.RepoSizeBytes == nil || *stats2.RepoSizeBytes != 13000 {
		t.Errorf("re-posted repo_size_bytes = %v, want 13000", stats2.RepoSizeBytes)
	}
	if stats2.CodeGraphFiles != nil {
		t.Errorf("re-posted codegraph_files = %v, want NULL", stats2.CodeGraphFiles)
	}
}

func TestAdminRunGet_SurfacesStats(t *testing.T) {
	srv, st := newAdminRunsFixture(t)
	pa := adminRunsFixtureToken(t)
	ctx := context.Background()

	// A run without stats → the stats key is absent.
	code, body := tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-acme-boop-2-bbbbbbb")
	if code != http.StatusOK {
		t.Fatalf("detail status = %d", code)
	}
	if strings.Contains(body, `"stats"`) {
		t.Errorf("stats should be absent when not reported: %s", body)
	}

	// A run with stats → the object rides the detail response.
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-a-b-stats-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 9,
		CommitSHA: "aaaaaaa", Status: store.StatusSucceeded, StartedAt: time.Now(),
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := st.UpsertRunStats(ctx, store.RunStats{
		RunID:                "boop-a-b-stats-aaaaaaa",
		RepoSizeBytes:        int64ptr(12345),
		CodeGraphInitialized: true,
		CodeGraphIndexMS:     int64ptr(4600),
	}); err != nil {
		t.Fatalf("seed stats: %v", err)
	}
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/runs/boop-a-b-stats-aaaaaaa")
	if code != http.StatusOK {
		t.Fatalf("stats detail status = %d; body=%s", code, body)
	}
	if !strings.Contains(body, `"stats"`) || !strings.Contains(body, `"codegraph_initialized":true`) {
		t.Errorf("stats missing from detail: %s", body)
	}
}
