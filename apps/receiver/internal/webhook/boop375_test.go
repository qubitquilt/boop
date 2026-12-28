package webhook

// BOOP-124: the summary artifact lands as an artifact row AND a
// pr_summaries row (the parsed payload rides the index POST),
// and the prior_summary read serves the PR's latest summary for
// the narrate stage's prior context.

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

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newBOOP375Fixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	for _, runID := range []string{"run-1", "run-2"} {
		now := time.Now().UTC()
		if _, err := st.UpsertRun(ctx, store.Run{
			ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
			CommitSHA: "abc1234", Status: store.StatusSucceeded,
			StartedAt: now, CreatedAt: now, UpdatedAt: now, TenantID: "acme",
		}); err != nil {
			t.Fatalf("seed run %s: %v", runID, err)
		}
	}
	h := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/runs/{id}/artifacts/index", h.IndexArtifact)
	mux.HandleFunc("GET /api/runs/{id}/prior_summary", h.PriorSummaryGet)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func TestBOOP375_SummaryArtifactPersists(t *testing.T) {
	srv, st := newBOOP375Fixture(t)
	payload := map[string]any{
		"head_sha": "abc1234",
		"verdict":  "high",
		"classification": map[string]any{
			"type": "bug_fix", "confidence": "high", "degraded": true,
		},
		"narrative":            "## Review\nThe table.",
		"lenses":               map[string]any{"run": []string{"economy"}, "failed": []string{}, "skipped": []string{}},
		"findings_by_severity": map[string]any{"high": 2, "info": 1},
		"files_touched":        []string{"a.go", "b.go"},
		"coverage_gaps":        []string{"rtk disabled"},
		"failed_experts":       []any{},
	}
	b, _ := json.Marshal(map[string]any{
		"kind":       "summary",
		"key":        "acme/acme-boop/run-2/summary/summary.json",
		"size_bytes": 1024,
		"sha256":     "deadbeef",
		"summary":    payload,
	})
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/run-2/artifacts/index", bytes.NewReader(b))
	req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, "run-2"))
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d", res.StatusCode)
	}

	// The artifact row recorded, and the pr_summaries row next to
	// it.
	arts, err := st.ListArtifacts(context.Background(), "run-2")
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(arts) != 1 || arts[0].Kind != "summary" {
		t.Fatalf("artifact row = %+v, want one summary", arts)
	}
	su, err := st.GetPRSummary(context.Background(), "run-2")
	if err != nil {
		t.Fatalf("pr summary read: %v", err)
	}
	if su.TenantID != "acme" || su.PRNumber != 7 || su.Verdict != "high" {
		t.Errorf("summary anchors wrong: %+v", su)
	}
	if su.Narrative != "## Review\nThe table." {
		t.Errorf("narrative missing: %+v", su)
	}
	if len(su.Classification) == 0 || su.Lenses == "" || su.FindingsBySeverity == "" {
		t.Errorf("structured columns missing: %+v", su)
	}
	// BOOP-456: presence is not shape. Unmarshal what persistPRSummary
	// stored — the seam between the runner's artifact POST, the
	// ingest struct, and the column — so a regression that stores a
	// quoted string (or drops a field) fails here, not on a runner
	// three surfaces away.
	var storedCls struct {
		Type       string `json:"type"`
		Confidence string `json:"confidence"`
		Degraded   *bool  `json:"degraded,omitempty"`
	}
	if err := json.Unmarshal(su.Classification, &storedCls); err != nil {
		t.Fatalf("stored classification must read as an object, got %q: %v", su.Classification, err)
	}
	if storedCls.Type != "bug_fix" || storedCls.Confidence != "high" {
		t.Errorf("stored classification = %+v, want bug_fix/high", storedCls)
	}
	if storedCls.Degraded == nil || !*storedCls.Degraded {
		t.Errorf("stored classification lost degraded: %+v", storedCls)
	}
	if su.S3Key != "acme/acme-boop/run-2/summary/summary.json" {
		t.Errorf("s3_key = %q", su.S3Key)
	}
}

func TestBOOP375_PriorSummaryRead(t *testing.T) {
	srv, st := newBOOP375Fixture(t)
	ctx := context.Background()

	// No summary yet: 200 with a null summary — first-review
	// shape.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/runs/run-2/prior_summary", nil)
	req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, "run-2"))
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	var body priorSummaryResponse
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	res.Body.Close()
	if body.Summary != nil {
		t.Errorf("expected a null summary on an unseeded PR: %+v", body.Summary)
	}

	// Run-1 posts a summary; run-2 reads it back. The seed writes
	// the classification the way persistPRSummary stores it: the
	// object's raw JSON in the TEXT column.
	if _, err := st.UpsertPRSummary(ctx, store.PRSummary{
		RunID: "run-1", TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: "abc1234", Verdict: "medium", Narrative: "prior context",
		Classification: json.RawMessage(`{"type":"bug_fix","confidence":"high"}`),
	}); err != nil {
		t.Fatalf("seed summary: %v", err)
	}
	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/api/runs/run-2/prior_summary", nil)
	req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, "run-2"))
	res, err = srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET 2: %v", err)
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatalf("decode 2: %v", err)
	}
	res.Body.Close()
	if body.Summary == nil || body.Summary.Narrative != "prior context" || body.Summary.RunID != "run-1" {
		t.Fatalf("prior summary wrong: %+v", body.Summary)
	}
	// BOOP-456: the classification must serve as an OBJECT. The
	// TEXT column marshaled back out as a quoted string before the
	// fix, and the runner read `{ type: undefined, confidence:
	// undefined }` off it — the failure this pins.
	var cls struct {
		Type       string `json:"type"`
		Confidence string `json:"confidence"`
	}
	if err := json.Unmarshal(body.Summary.Classification, &cls); err != nil {
		t.Fatalf("classification must serve as an object, got %q: %v", body.Summary.Classification, err)
	}
	if cls.Type != "bug_fix" || cls.Confidence != "high" {
		t.Errorf("classification = %+v, want bug_fix/high", cls)
	}

	// The run's own summary is excluded: run-1 reading back must
	// get null even though its own row exists.
	if _, err := st.UpsertPRSummary(ctx, store.PRSummary{
		RunID: "run-2", TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: "abc1234", Narrative: "self",
	}); err != nil {
		t.Fatalf("seed own summary: %v", err)
	}
	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/api/runs/run-2/prior_summary", nil)
	req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, "run-2"))
	res, err = srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET 3: %v", err)
	}
	body = priorSummaryResponse{}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatalf("decode 3: %v", err)
	}
	res.Body.Close()
	if body.Summary == nil || body.Summary.RunID != "run-1" {
		t.Errorf("self summary leaked: %+v", body.Summary)
	}

	// The token gate: a wrong run's token is unauthorized.
	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/api/runs/run-2/prior_summary", nil)
	req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, "run-1"))
	res, err = srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET 4: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Errorf("cross-run token status = %d, want 401", res.StatusCode)
	}
}
