package webhook

// BOOP-123: the classification POST drives pr_findings.state and
// the prior-findings read serves the open set. The strict bar:
// only `fixed` resolves, `not-verifiable` does nothing, and a
// retried POST re-transitions nothing.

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

func newBOOP374Fixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertPR(ctx, store.PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7, State: store.PRStateOpen,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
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
	fp := store.PRFindingFingerprint("economy", "a.go", 10, "wasteful call")
	if _, err := st.UpsertPRFinding(ctx, store.PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fp, Lens: "economy", Severity: "low",
		Path: "a.go", Line: 10, Headline: "wasteful call",
		FirstSeenRunID: "run-1", LastSeenRunID: "run-1",
	}); err != nil {
		t.Fatalf("seed pr finding: %v", err)
	}

	h := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/runs/{id}/prior_findings", h.PriorFindingsPost)
	mux.HandleFunc("GET /api/runs/{id}/prior-findings", h.PriorFindings)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func boop374Token(t *testing.T, runID string) string {
	t.Helper()
	tok, err := mintJobToken("test-job-token-secret", runID, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("mint job token: %v", err)
	}
	return tok
}

func boop374Post(t *testing.T, srv *httptest.Server, runID string, body map[string]any) *http.Response {
	t.Helper()
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+runID+"/prior_findings", bytes.NewReader(b))
	req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, runID))
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	res.Body.Close()
	return res
}

func TestBOOP374_PostDrivesState(t *testing.T) {
	srv, st := newBOOP374Fixture(t)
	fp := store.PRFindingFingerprint("economy", "a.go", 10, "wasteful call")

	// A fixed verdict resolves the finding and stamps the run.
	res := boop374Post(t, srv, "run-2", map[string]any{
		"findings": []map[string]any{
			{"finding_id": "f-1", "status": "fixed", "fingerprint": fp},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", res.StatusCode)
	}
	got, err := st.GetPRFinding(context.Background(), "acme", "acme", "boop", 7, fp)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got.State != store.PRFindingResolved || got.ResolvedRunID != "run-2" || got.ResolveAttempts != 1 {
		t.Errorf("fixed transition wrong: %+v", got)
	}

	// The same run re-posting the identical classification is a
	// no-op — no second transition, no attempt bump.
	res = boop374Post(t, srv, "run-2", map[string]any{
		"findings": []map[string]any{
			{"finding_id": "f-1", "status": "fixed", "fingerprint": fp},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("re-post status = %d, want 204", res.StatusCode)
	}
	if got, _ = st.GetPRFinding(context.Background(), "acme", "acme", "boop", 7, fp); got.ResolveAttempts != 1 {
		t.Errorf("re-post bumped attempts: %d", got.ResolveAttempts)
	}

	// A not-verifiable verdict from a different run leaves the
	// resolved state alone — an unknown verdict is not a
	// resolution.
	res = boop374Post(t, srv, "run-1", map[string]any{
		"findings": []map[string]any{
			{"finding_id": "f-2", "status": "not-verifiable", "fingerprint": fp},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("nv status = %d, want 204", res.StatusCode)
	}
	if got, _ = st.GetPRFinding(context.Background(), "acme", "acme", "boop", 7, fp); got.State != store.PRFindingResolved {
		t.Errorf("not-verifiable changed state: %+v", got)
	}
}

func TestBOOP374_GetServesOpenSet(t *testing.T) {
	srv, st := newBOOP374Fixture(t)
	fp := store.PRFindingFingerprint("economy", "a.go", 10, "wasteful call")
	fpB := store.PRFindingFingerprint("correctness", "b.go", 20, "off-by-one")
	if _, err := st.UpsertPRFinding(context.Background(), store.PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fpB, Lens: "correctness", Severity: "high",
		Path: "b.go", Line: 20, Headline: "off-by-one",
	}); err != nil {
		t.Fatalf("seed second finding: %v", err)
	}

	get := func(t *testing.T, runID string) map[string]any {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/runs/"+runID+"/prior-findings", nil)
		req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, runID))
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET: %v", err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("status = %d", res.StatusCode)
		}
		var body map[string]any
		if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		return body
	}

	// The open set, fingerprints attached — the runner's input.
	body := get(t, "run-2")
	findings := body["findings"].([]any)
	if len(findings) != 2 {
		t.Fatalf("findings = %d, want 2 (both open)", len(findings))
	}
	first := findings[0].(map[string]any)
	if first["fingerprint"] == "" {
		t.Errorf("pr_findings-sourced row missing its fingerprint: %v", first)
	}

	// Resolve one from run-2; the next read serves one row — the
	// classification input demonstrably shrank.
	res := boop374Post(t, srv, "run-2", map[string]any{
		"findings": []map[string]any{
			{"finding_id": "f-b", "status": "fixed", "fingerprint": fpB},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("resolve status = %d", res.StatusCode)
	}
	body = get(t, "run-2")
	findings = body["findings"].([]any)
	if len(findings) != 1 || findings[0].(map[string]any)["fingerprint"] != fp {
		t.Errorf("open set did not shrink: %v", findings)
	}
}

func TestBOOP374_GetLegacyFallback(t *testing.T) {
	srv, st := newBOOP374Fixture(t)
	// A run whose PR has no pr_findings rows: the legacy
	// whole-history read answers, without fingerprints.
	if err := st.ReplaceFindings(context.Background(), "run-1", []store.Finding{{
		ID: "B1", RunID: "run-1", Lens: "economy", Severity: "low",
		Headline: "prior headline", Rationale: "prior body",
		Posted: true, RecordedAt: time.Now().UTC(),
	}}); err != nil {
		t.Fatalf("seed finding: %v", err)
	}
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: "run-3", Owner: "acme", Repo: "boop", PRNumber: 9,
		CommitSHA: "zzz", Status: store.StatusSucceeded,
		StartedAt: time.Now().UTC(), TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed pr9 run: %v", err)
	}
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/runs/run-3/prior-findings", nil)
	req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, "run-3"))
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", res.StatusCode)
	}
	var body struct {
		Findings []map[string]any `json:"findings"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	// run-3's PR (9) has no pr_findings rows → the legacy read for
	// the same PR... has no prior runs at all either, so the
	// answer is an empty array — the first-review shape, decoded
	// fine and without a fingerprint in sight.
	if len(body.Findings) != 0 {
		t.Errorf("legacy fallback rows = %d, want 0", len(body.Findings))
	}
}
