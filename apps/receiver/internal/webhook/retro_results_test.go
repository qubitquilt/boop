package webhook

// BOOP-102 handler tests: the retro result write path.
//
// The 202-on-unknown-run behaviour is load-bearing: the runner's helpers
// return ErrUnknownRun for anything that can hit a missing run, and the
// handler maps it to 202 specifically so a write racing a run row is retried
// rather than lost.

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// boop344Token mints against the secret newBOOP344Handler configures.
func boop344Token(t *testing.T, jobName string) string {
	t.Helper()
	tok, err := mintJobToken("s", jobName, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("mintJobToken(%s): %v", jobName, err)
	}
	return tok
}

func boop347Seed(t *testing.T, h *Handler, runID string) {
	t.Helper()
	ctx := context.Background()
	if _, err := h.store.UpsertTenant(ctx, store.Tenant{
		ID: "tenant-1", DisplayName: "t", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 1,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := "2026-10-09T00:00:00Z"
	// BOOP-121: the runs FK demands a prs row per seeded run.
	if err := h.store.EnsurePR(ctx, "tenant-1", "acme", "widgets", 42); err != nil {
		t.Fatalf("ensure pr: %v", err)
	}
	if _, err := h.store.DB().ExecContext(ctx, `
		INSERT INTO runs (id, owner, repo, pr_number, commit_sha, status, tenant_id,
			started_at, ended_at, duration_ms, created_at, updated_at)
		VALUES ($1,'acme','widgets',42,'abc1234','succeeded','tenant-1',$2,$2,1000,$2,$2)
	`, runID, now); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if _, _, err := h.store.CreateRetrospective(ctx, store.Retrospective{
		ID: "retro-" + runID, RunID: runID, TenantID: "tenant-1",
		Stratum: store.RetroStratumBaseline, WindowSeed: "seed",
		Status:        store.RetroStatusPending,
		ReviewedOwner: "acme", ReviewedRepo: "widgets",
		ReviewedPR: 42, ReviewedSHA: "abc1234",
	}); err != nil {
		t.Fatalf("seed retrospective: %v", err)
	}
}

func boop347Body() map[string]any {
	return map[string]any{
		"verdicts": []map[string]any{
			{"finding_id": "B-1", "verdict": "true_positive", "rationale": "confirmed by 3 reactions"},
		},
		"observations": []map[string]any{
			{
				"subsystem":        "kill_filter",
				"signature":        "kill-filter.over-reject.no-anchor",
				"severity":         "high",
				"claim":            "9 of 34 rejected findings had no path:line anchor",
				"evidence":         []string{"artifact-index.json", "findings:rejected_reason=no path:line"},
				"suggested_change": "Front-run the anchor gate at the lens boundary",
				"finding_id":       nil,
			},
		},
		"notes": map[string]string{"validator_unavailable_share": "0.00"},
		"counters": map[string]any{
			"findings_total": 34, "true_positives": 22, "false_positives": 4,
			"severity_mismatch": 3, "observations_count": 1,
			"retro_cost_usd": 0.041, "retro_input_tokens": 84210,
			"retro_output_tokens": 6120, "model": "z-ai/glm-5.3-flash",
		},
	}
}

func boop347Post(t *testing.T, h *Handler, runID, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if err := json.NewEncoder(&buf).Encode(body); err != nil {
		t.Fatalf("encode: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/retrospective", &buf)
	req.SetPathValue("id", runID)
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	rec := httptest.NewRecorder()
	h.RetroResultPost(rec, req)
	return rec
}

func TestBOOP347_ResultPostPersistsAndRecomputes(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	boop347Seed(t, h, "run-1")

	rec := boop347Post(t, h, "run-1", boop344Token(t, "run-1"), boop347Body())
	if rec.Code != http.StatusOK {
		t.Fatalf("POST = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if out["observations_written"].(float64) != 1 {
		t.Errorf("observations_written = %v, want 1", out["observations_written"])
	}

	row, err := h.store.GetRetrospectiveForRun(ctx, "run-1")
	if err != nil {
		t.Fatalf("GetRetrospectiveForRun: %v", err)
	}
	if row.Status != store.RetroStatusSucceeded {
		t.Errorf("status = %q, want succeeded", row.Status)
	}
	if row.FindingsTotal != 34 || row.TruePositives != 22 {
		t.Errorf("counters did not land: %+v", row)
	}
	themes, _ := h.store.ListRetroThemes(ctx, store.ListRetroThemesFilter{})
	if len(themes) != 1 || themes[0].Signature != "kill-filter.over-reject.no-anchor" {
		t.Fatalf("theme rollup did not recompute: %+v", themes)
	}
}

// The Job may retry after a transient failure. A 409 would turn a retry into
// a permanent failure.
func TestBOOP347_SecondPostReplacesAndReturns200(t *testing.T) {
	h := newBOOP344Handler(t)
	boop347Seed(t, h, "run-1")
	tok := boop344Token(t, "run-1")
	for i := 0; i < 2; i++ {
		if rec := boop347Post(t, h, "run-1", tok, boop347Body()); rec.Code != http.StatusOK {
			t.Fatalf("POST %d = %d, want 200", i, rec.Code)
		}
	}
	got, _ := h.store.ListObservationsForRun(context.Background(), "run-1")
	if len(got) != 1 {
		t.Fatalf("want 1 observation after two POSTs, got %d", len(got))
	}
}

// A POST for a run that does not exist returns 202 so the runner retries.
func TestBOOP347_UnknownRunReturns202(t *testing.T) {
	h := newBOOP344Handler(t)
	rec := boop347Post(t, h, "never-created", boop344Token(t, "never-created"), boop347Body())
	if rec.Code != http.StatusAccepted {
		t.Fatalf("want 202, got %d", rec.Code)
	}
}

// The HMAC anchors on the URL :id, so Job A's token cannot write Job B.
func TestBOOP347_ForeignTokenIs401(t *testing.T) {
	h := newBOOP344Handler(t)
	boop347Seed(t, h, "run-1")
	rec := boop347Post(t, h, "run-1", boop344Token(t, "some-other-job"), boop347Body())
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("want 401, got %d", rec.Code)
	}
	got, _ := h.store.ListObservationsForRun(context.Background(), "run-1")
	if len(got) != 0 {
		t.Fatalf("an unauthorized POST wrote %d observations", len(got))
	}
}

// The 64 KiB cap is a real constraint, not a default.
func TestBOOP347_OversizedBodyRejected(t *testing.T) {
	h := newBOOP344Handler(t)
	boop347Seed(t, h, "run-1")
	huge := bytes.Repeat([]byte("x"), 70*1024)
	req := httptest.NewRequest(http.MethodPost, "/api/runs/run-1/retrospective", bytes.NewReader(huge))
	req.SetPathValue("id", "run-1")
	req.Header.Set("X-BOOP-Runner-Token", boop344Token(t, "run-1"))
	rec := httptest.NewRecorder()
	h.RetroResultPost(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("want 400, got %d", rec.Code)
	}
	got, _ := h.store.ListObservationsForRun(context.Background(), "run-1")
	if len(got) != 0 {
		t.Fatalf("an oversized body wrote %d observations", len(got))
	}
}

// A malformed observation is rejected at the handler, before the store can
// leave a succeeded row behind.
func TestBOOP347_MalformedObservationIs400(t *testing.T) {
	h := newBOOP344Handler(t)
	boop347Seed(t, h, "run-1")
	tok := boop344Token(t, "run-1")

	// Missing subsystem.
	rec := boop347Post(t, h, "run-1", tok, map[string]any{
		"observations": []map[string]any{
			{"signature": "s", "severity": "high", "claim": "c", "suggested_change": "x"},
		},
	})
	if rec.Code != http.StatusBadRequest {
		t.Errorf("missing subsystem: want 400, got %d", rec.Code)
	}

	// Bad severity.
	rec = boop347Post(t, h, "run-1", tok, map[string]any{
		"observations": []map[string]any{
			{"subsystem": "kill_filter", "signature": "s", "severity": "critical",
				"claim": "c", "suggested_change": "x"},
		},
	})
	if rec.Code != http.StatusBadRequest {
		t.Errorf("bad severity: want 400, got %d", rec.Code)
	}

	got, _ := h.store.ListObservationsForRun(context.Background(), "run-1")
	if len(got) != 0 {
		t.Fatalf("a malformed body wrote %d observations", len(got))
	}
	row, _ := h.store.GetRetrospectiveForRun(context.Background(), "run-1")
	if row.Status == store.RetroStatusSucceeded {
		t.Error("a rejected body left the row at succeeded")
	}
}

func TestBOOP347_ResultGetReturnsRowAndObservations(t *testing.T) {
	h := newBOOP344Handler(t)
	boop347Seed(t, h, "run-1")
	if rec := boop347Post(t, h, "run-1", boop344Token(t, "run-1"), boop347Body()); rec.Code != http.StatusOK {
		t.Fatalf("POST = %d", rec.Code)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/runs/run-1/retrospective", nil)
	req.SetPathValue("id", "run-1")
	rec := httptest.NewRecorder()
	h.RetroResultGet(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET = %d", rec.Code)
	}
	var out struct {
		Retrospective store.Retrospective      `json:"retrospective"`
		Observations  []store.RetroObservation `json:"observations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(out.Observations) != 1 {
		t.Fatalf("want 1 observation, got %d", len(out.Observations))
	}
	if out.Observations[0].Signature != "kill-filter.over-reject.no-anchor" {
		t.Errorf("unexpected signature %q", out.Observations[0].Signature)
	}
}

func TestBOOP347_ResultGetUnknownRunIs404(t *testing.T) {
	h := newBOOP344Handler(t)
	req := httptest.NewRequest(http.MethodGet, "/api/runs/nope/retrospective", nil)
	req.SetPathValue("id", "nope")
	rec := httptest.NewRecorder()
	h.RetroResultGet(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("want 404, got %d", rec.Code)
	}
}

// A Job killed mid-run leaves the row at `running`; the sweep must clear it.
func TestBOOP347_StuckSweepMarksFailed(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	boop347Seed(t, h, "run-1")
	if _, err := h.store.UpdateRetrospectiveStatus(ctx, "retro-run-1", store.RetroStatusRunning, ""); err != nil {
		t.Fatalf("mark running: %v", err)
	}
	// Not yet past the deadline.
	if err := h.sweepStuckRetrospectives(ctx); err != nil {
		t.Fatalf("sweep: %v", err)
	}
	row, _ := h.store.GetRetrospectiveForRun(ctx, "run-1")
	if row.Status != store.RetroStatusRunning {
		t.Errorf("a fresh running row was swept: %q", row.Status)
	}

	// Backdate past the deadline, as a killed Job would leave it.
	if _, err := h.store.DB().ExecContext(ctx,
		`UPDATE retrospectives SET started_at = $1 WHERE id = 'retro-run-1'`,
		time.Now().UTC().Add(-2*StuckRetroDeadline).Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("backdate: %v", err)
	}
	if err := h.sweepStuckRetrospectives(ctx); err != nil {
		t.Fatalf("sweep: %v", err)
	}
	row, _ = h.store.GetRetrospectiveForRun(ctx, "run-1")
	if row.Status != store.RetroStatusFailed {
		t.Errorf("status = %q, want failed", row.Status)
	}
	if row.Error == nil {
		t.Error("the sweep must record why the row failed")
	}
}
