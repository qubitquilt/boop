package webhook

// BOOP-103 admin-surface tests.
//
// The behaviors worth pinning are the anti-misreading guards. Each one
// exists because the alternative is an admin page that invites a decision
// the sample cannot support — a worse failure than showing nothing.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

func boop348Seed(t *testing.T, h *Handler) {
	t.Helper()
	ctx := context.Background()
	if _, err := h.store.UpsertTenant(ctx, store.Tenant{
		ID: "tenant-1", DisplayName: "t", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 1,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := "2026-10-09T00:00:00Z"
	// BOOP-121: the runs FK demands a prs row per seeded run;
	// the ensure is what a real writer now does first.
	for _, pr := range []int{42, 43} {
		if err := h.store.EnsurePR(ctx, "tenant-1", "acme", "widgets", pr); err != nil {
			t.Fatalf("ensure pr %d: %v", pr, err)
		}
	}
	if _, err := h.store.DB().ExecContext(ctx, `
		INSERT INTO runs (id, owner, repo, pr_number, commit_sha, status, tenant_id,
			started_at, ended_at, duration_ms, created_at, updated_at)
		VALUES ('run-1','acme','widgets',42,'abc1234','succeeded','tenant-1',$1,$1,1000,$1,$1),
		       ('run-2','acme','widgets',43,'abc1235','failed','tenant-1',$1,$1,1000,$1,$1)
	`, now); err != nil {
		t.Fatalf("seed runs: %v", err)
	}
	for i, id := range []string{"run-1", "run-2"} {
		r := store.Retrospective{
			ID: "retro-" + id, RunID: id, TenantID: "tenant-1",
			Stratum: store.RetroStratumBaseline, WindowSeed: "2026-10-09T14",
			Status: store.RetroStatusPending, ReviewedOwner: "acme", ReviewedRepo: "widgets",
			ReviewedPR: int64(42 + i), ReviewedSHA: "abc1234",
		}
		if id == "run-2" {
			r.Stratum = store.RetroStratumRunFailed
		}
		if _, _, err := h.store.CreateRetrospective(ctx, r); err != nil {
			t.Fatalf("seed retro %s: %v", id, err)
		}
	}
	if err := h.store.WriteRetroResult(ctx, "run-1", []store.RetroObservation{{
		Subsystem:       store.RetroSubsystemKillFilter,
		Signature:       "kill-filter.over-reject.no-anchor",
		Severity:        store.RetroSeverityHigh,
		Claim:           "9 of 34 rejected findings had no path:line anchor",
		Evidence:        []string{"findings:rejected_reason=no path:line"},
		SuggestedChange: "Front-run the anchor gate",
	}}, store.RetroCounters{FindingsTotal: 34, TruePositives: 22, CostUSD: 0.041}); err != nil {
		t.Fatalf("seed result: %v", err)
	}
}

func boop348Get(t *testing.T, h *Handler, url string, pathValues map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, url, nil)
	req.Header.Set("Accept", "application/json")
	for k, v := range pathValues {
		req.SetPathValue(k, v)
	}
	rec := httptest.NewRecorder()
	// Route on the PATH only — query strings belong to the handler under
	// test, not to the dispatcher.
	switch pathOnly(url) {
	case "/api/admin/retrospectives":
		h.AdminRetrospectivesList(rec, req)
	case "/api/admin/retro-themes":
		h.AdminRetroThemesList(rec, req)
	default:
		h.AdminRetrospectiveGet(rec, req)
	}
	return rec
}

func pathOnly(rawURL string) string {
	if i := strings.IndexByte(rawURL, '?'); i >= 0 {
		return rawURL[:i]
	}
	return rawURL
}

// THE gate: an unfiltered rollup is a 400, not everything.
func TestBOOP348_RetroThemesWithoutFilterIs400(t *testing.T) {
	h := newBOOP344Handler(t)
	boop348Seed(t, h)
	rec := boop348Get(t, h, "/api/admin/retro-themes", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("want 400 for an unfiltered read, got %d", rec.Code)
	}
	if body := rec.Body.String(); !strings.Contains(body, "subsystem") {
		t.Errorf("the 400 must name the filter it wants, got %q", body)
	}
}

func TestBOOP348_RetroThemesWithSubsystemFilterIs200(t *testing.T) {
	h := newBOOP344Handler(t)
	boop348Seed(t, h)
	rec := boop348Get(t, h, "/api/admin/retro-themes?subsystem=kill_filter", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("want 200, got %d (body %s)", rec.Code, rec.Body.String())
	}
	var out adminRetroThemesResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(out.Themes) != 1 || out.Themes[0].Signature != "kill-filter.over-reject.no-anchor" {
		t.Fatalf("unexpected themes: %+v", out.Themes)
	}
	// A theme rollup spans strata by construction, so it never supports a
	// population claim.
	if out.PopulationClaimSupported {
		t.Error("a theme rollup must not claim population support")
	}
}

func TestBOOP348_RetroThemesRejectsUnknownSubsystem(t *testing.T) {
	h := newBOOP344Handler(t)
	rec := boop348Get(t, h, "/api/admin/retro-themes?subsystem=magic", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("want 400, got %d", rec.Code)
	}
}

func TestBOOP348_RetroThemesAcceptsMinOccurrencesAsAFilter(t *testing.T) {
	h := newBOOP344Handler(t)
	boop348Seed(t, h)
	if rec := boop348Get(t, h, "/api/admin/retro-themes?min_occurrences=1", nil); rec.Code != http.StatusOK {
		t.Fatalf("min_occurrences is a valid filter: got %d", rec.Code)
	}
	if rec := boop348Get(t, h, "/api/admin/retro-themes?min_occurrences=zero", nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("want 400 for a non-numeric min_occurrences, got %d", rec.Code)
	}
}

// The list must always carry the denominator and the population flag.
func TestBOOP348_ListCarriesDenominatorAndPopulationFlag(t *testing.T) {
	h := newBOOP344Handler(t)
	boop348Seed(t, h)
	// The seeded retrospectives are stamped with the DATABASE clock's
	// now(); the handler builds its default window from the host
	// clock. Where the two clocks differ by a few ms (Docker Desktop's
	// VM clock on macOS), a now-24h..now window can end before rows
	// inserted milliseconds earlier, emptying the denominator. A
	// window with headroom on both sides tests the same contract
	// without depending on the two clocks agreeing.
	from := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339)
	to := time.Now().UTC().Add(time.Hour).Format(time.RFC3339)
	rec := boop348Get(t, h, "/api/admin/retrospectives?from="+from+"&to="+to, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("want 200, got %d (body %s)", rec.Code, rec.Body.String())
	}
	var raw map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if _, ok := raw["sampled_runs_by_stratum"]; !ok {
		t.Error("sampled_runs_by_stratum must be present on every list response")
	}
	if _, ok := raw["population_claim_supported"]; !ok {
		t.Error("population_claim_supported must be present on every list response")
	}
	counts := raw["sampled_runs_by_stratum"].(map[string]any)
	if counts["baseline"] == nil || counts["run_failed"] == nil {
		t.Errorf("the denominator should name both strata, got %v", counts)
	}
	if raw["window_seed"] != "2026-10-09T14" {
		t.Errorf("window_seed = %v, want the sampler's seed", raw["window_seed"])
	}
}

// Only baseline supports a population claim. run_failed is 5% of the sample
// and 100% failures.
func TestBOOP348_PopulationClaimOnlyForBaseline(t *testing.T) {
	h := newBOOP344Handler(t)
	boop348Seed(t, h)

	baseline := boop348Get(t, h, "/api/admin/retrospectives?stratum=baseline", nil)
	var b adminRetrospectivesResponse
	if err := json.Unmarshal(baseline.Body.Bytes(), &b); err != nil {
		t.Fatalf("unmarshal baseline: %v", err)
	}
	if !b.PopulationClaimSupported {
		t.Error("baseline must support a population claim")
	}

	failed := boop348Get(t, h, "/api/admin/retrospectives?stratum=run_failed", nil)
	var f adminRetrospectivesResponse
	if err := json.Unmarshal(failed.Body.Bytes(), &f); err != nil {
		t.Fatalf("unmarshal run_failed: %v", err)
	}
	if f.PopulationClaimSupported {
		t.Error("run_failed must NOT support a population claim")
	}
	for _, s := range []string{"negative_reaction", "low_feedback", "prior_still_open"} {
		rec := boop348Get(t, h, "/api/admin/retrospectives?stratum="+s, nil)
		var out adminRetrospectivesResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("unmarshal %s: %v", s, err)
		}
		if out.PopulationClaimSupported {
			t.Errorf("%s must NOT support a population claim", s)
		}
	}
}

func TestBOOP348_ListRejectsBadParams(t *testing.T) {
	h := newBOOP344Handler(t)
	cases := []string{
		"/api/admin/retrospectives?stratum=magic",
		"/api/admin/retrospectives?status=done",
		"/api/admin/retrospectives?from=yesterday",
		"/api/admin/retrospectives?cursor=soon",
	}
	for _, url := range cases {
		if rec := boop348Get(t, h, url, nil); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: want 400, got %d", url, rec.Code)
		}
	}
}

func TestBOOP348_ListFiltersByStratum(t *testing.T) {
	h := newBOOP344Handler(t)
	boop348Seed(t, h)
	rec := boop348Get(t, h, "/api/admin/retrospectives?stratum=run_failed", nil)
	var out adminRetrospectivesResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(out.Retrospectives) != 1 {
		t.Fatalf("want 1 run_failed retrospective, got %d", len(out.Retrospectives))
	}
	if out.Retrospectives[0].Stratum != store.RetroStratumRunFailed {
		t.Errorf("stratum = %q", out.Retrospectives[0].Stratum)
	}
}

func TestBOOP348_DetailReturnsRowAndObservations(t *testing.T) {
	h := newBOOP344Handler(t)
	boop348Seed(t, h)
	rec := boop348Get(t, h, "/api/admin/retrospectives/retro-run-1",
		map[string]string{"id": "retro-run-1"})
	if rec.Code != http.StatusOK {
		t.Fatalf("want 200, got %d (body %s)", rec.Code, rec.Body.String())
	}
	var out adminRetrospectiveDetailResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if out.Retrospective.ID != "retro-run-1" {
		t.Errorf("id = %q", out.Retrospective.ID)
	}
	if len(out.Observations) != 1 {
		t.Fatalf("want 1 observation, got %d", len(out.Observations))
	}
	if !out.PopulationClaimSupported {
		t.Error("a baseline retrospective's detail should support the claim")
	}
}

func TestBOOP348_DetailUnknownIs404(t *testing.T) {
	h := newBOOP344Handler(t)
	rec := boop348Get(t, h, "/api/admin/retrospectives/nope",
		map[string]string{"id": "nope"})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("want 404, got %d", rec.Code)
	}
}

func TestBOOP348_NoStoreIs503(t *testing.T) {
	h := &Handler{logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	for _, fn := range []func(http.ResponseWriter, *http.Request){
		h.AdminRetrospectivesList, h.AdminRetrospectiveGet, h.AdminRetroThemesList,
	} {
		rec := httptest.NewRecorder()
		fn(rec, httptest.NewRequest(http.MethodGet, "/x", nil))
		if rec.Code != http.StatusServiceUnavailable {
			t.Errorf("want 503 without a store, got %d", rec.Code)
		}
	}
}
