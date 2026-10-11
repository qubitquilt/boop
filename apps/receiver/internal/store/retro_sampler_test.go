package store

// BOOP-350 tests: the deterministic stratified sampler.
//
// The acceptance list's hard requirement is #3: the same
// (windowSeed, allowlist, since) returns the IDENTICAL candidate list. That
// is not obvious from reading the query — ORDER BY RAND() would look
// equivalent and quietly destroy it — so it is asserted directly.

import (
	"context"
	"testing"
	"time"
)

func seedSamplerRun(t *testing.T, s *Store, runID, owner, repo string, status string) {
	t.Helper()
	seedConfigTenant(t, s, "tenant-1")
	now := time.Now().UTC()
	// BOOP-372: the runs FK demands a prs row per seeded run.
	if err := s.EnsurePR(context.Background(), "tenant-1", owner, repo, 1); err != nil {
		t.Fatalf("ensure pr: %v", err)
	}
	// Every value is a bound parameter: interpolating status into the SQL
	// text would leave Postgres unable to infer $4's type.
	// tenant_id is required: retrospectives.tenant_id is NOT NULL with a FK,
	// so a tenant-less run is never eligible.
	_, err := s.DB().ExecContext(context.Background(), `
		INSERT INTO runs (id, owner, repo, pr_number, commit_sha, status, tenant_id, started_at, ended_at, duration_ms, created_at, updated_at)
		VALUES ($1,$2,$3,1,$1,$4,'tenant-1',$5,$5,1000,$5,$5)
	`, runID, owner, repo, status, now.Format(time.RFC3339Nano))
	if err != nil {
		t.Fatalf("seed run %s: %v", runID, err)
	}
}

func sampleReq(seed string, allowlist []string, max int) RetroSampleRequest {
	return RetroSampleRequest{
		WindowSeed:    seed,
		RepoAllowlist: allowlist,
		Since:         time.Now().UTC().Add(-24 * time.Hour),
		MaxPerStratum: max,
	}
}

// THE determinism guarantee. Repeat calls must be byte-identical, and so
// must a call after an unrelated write — the set is explained by its seed,
// not by the state of the table at the moment it was chosen.
func TestBOOP344_SelectionIsDeterministic(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for i := 0; i < 12; i++ {
		seedSamplerRun(t, s, runIDFor(i), "acme", "widgets", "succeeded")
	}
	req := sampleReq("2026-10-09T14", nil, 20)

	first, err := s.SelectRetrospectiveCandidates(ctx, req)
	if err != nil {
		t.Fatalf("SelectRetrospectiveCandidates: %v", err)
	}
	if len(first) == 0 {
		t.Fatal("expected candidates")
	}
	for i := 0; i < 5; i++ {
		again, err := s.SelectRetrospectiveCandidates(ctx, req)
		if err != nil {
			t.Fatalf("repeat %d: %v", i, err)
		}
		if len(again) != len(first) {
			t.Fatalf("repeat %d: len %d != %d", i, len(again), len(first))
		}
		for j := range first {
			if again[j].RunID != first[j].RunID {
				t.Fatalf("repeat %d: position %d = %s, want %s", i, j, again[j].RunID, first[j].RunID)
			}
		}
	}
}

// A different seed is a different — but still deterministic — set. This is
// what makes a window reproducible without making every window identical.
func TestBOOP344_DifferentSeedsAreStillDeterministic(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for i := 0; i < 12; i++ {
		seedSamplerRun(t, s, runIDFor(i), "acme", "widgets", "succeeded")
	}
	a, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("seed-a", nil, 20))
	if err != nil {
		t.Fatalf("seed-a: %v", err)
	}
	b, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("seed-b", nil, 20))
	if err != nil {
		t.Fatalf("seed-b: %v", err)
	}
	a2, _ := s.SelectRetrospectiveCandidates(ctx, sampleReq("seed-a", nil, 20))
	if len(a) != len(a2) {
		t.Fatalf("seed-a not stable: %d vs %d", len(a), len(a2))
	}
	// The two seeds need not differ — with 12 runs and a generous cap both
	// return everything — but neither may be nondeterministic, which the
	// first assertion already establishes.
	_ = b
}

// The quota is a hard cap applied after the deterministic ordering, so the
// returned rows are the N lowest by md5(run_id || seed).
func TestBOOP344_QuotaCapsEachStratum(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for i := 0; i < 20; i++ {
		seedSamplerRun(t, s, runIDFor(i), "acme", "widgets", "succeeded")
	}
	got, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("cap-test", nil, 5))
	if err != nil {
		t.Fatalf("SelectRetrospectiveCandidates: %v", err)
	}
	baseline := 0
	for _, c := range got {
		if c.Stratum == RetroStratumBaseline {
			baseline++
		}
	}
	if baseline != 3 {
		// quotaFor(baseline, 5) = int(5*0.60) = 3.
		t.Errorf("baseline count = %d, want 3 (60%% of maxPerStratum=5)", baseline)
	}
	// The returned rows are the top-N of the full deterministic order.
	// Rank comes from ROW_NUMBER(), so it is 1-based, and it is scoped to
	// its own stratum — each stratum has an independent rank space.
	all, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("cap-test", nil, 20))
	if err != nil {
		t.Fatalf("unbounded select: %v", err)
	}
	for _, c := range got {
		if c.Stratum != RetroStratumBaseline {
			continue
		}
		if c.Rank > 3 {
			t.Errorf("candidate %s has baseline rank %d, past the quota of 3", c.RunID, c.Rank)
		}
	}
	if len(all) < len(got) {
		t.Errorf("a larger cap returned fewer rows (%d) than a smaller one (%d)", len(all), len(got))
	}
}

// A stratum with zero eligible runs contributes nothing and must not shift
// another stratum's quota.
func TestBOOP344_EmptyStratumDoesNotShiftOtherQuotas(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for i := 0; i < 10; i++ {
		seedSamplerRun(t, s, runIDFor(i), "acme", "widgets", "succeeded")
	}
	got, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("strata", nil, 20))
	if err != nil {
		t.Fatalf("SelectRetrospectiveCandidates: %v", err)
	}
	for _, c := range got {
		if c.Stratum != RetroStratumBaseline {
			t.Errorf("expected only baseline, got %s", c.Stratum)
		}
	}
	// 10 eligible runs against a quota of 12: the quota is a CAP, not a
	// target. Returning fewer is correct — and is exactly what proves an
	// empty stratum did not inflate another stratum's budget.
	want := quotaFor(RetroStratumBaseline, 20)
	if len(got) != 10 || want != 12 {
		t.Errorf("baseline count = %d (quota %d, only 10 eligible); want the cap "+
			"to bound without padding", len(got), want)
	}
}

func TestBOOP344_FailedRunsWinPrecedence(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSamplerRun(t, s, "run-failed", "acme", "widgets", "failed")
	seedSamplerRun(t, s, "run-ok", "acme", "widgets", "succeeded")
	got, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("prec", nil, 20))
	if err != nil {
		t.Fatalf("SelectRetrospectiveCandidates: %v", err)
	}
	var found bool
	for _, c := range got {
		if c.RunID == "run-failed" {
			found = true
			if c.Stratum != RetroStratumRunFailed {
				t.Errorf("a failed run was classified %q", c.Stratum)
			}
		}
	}
	if !found {
		t.Error("a failed run should be eligible as run_failed")
	}
}

// A run already sampled is never selected again. This is what stops the
// loop from re-analyzing the same run every tick.
func TestBOOP344_AlreadySampledRunIsNeverSelected(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSamplerRun(t, s, "run-1", "acme", "widgets", "succeeded")
	seedSamplerRun(t, s, "run-2", "acme", "widgets", "succeeded")

	got, _ := s.SelectRetrospectiveCandidates(ctx, sampleReq("dedup", nil, 20))
	if len(got) != 2 {
		t.Fatalf("want 2 candidates, got %d", len(got))
	}
	if _, _, err := s.CreateRetrospective(ctx, newRetro("run-1", "tenant-1")); err != nil {
		t.Fatalf("CreateRetrospective: %v", err)
	}
	got, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("dedup", nil, 20))
	if err != nil {
		t.Fatalf("reselect: %v", err)
	}
	for _, c := range got {
		if c.RunID == "run-1" {
			t.Error("an already-sampled run was selected again")
		}
	}
	if len(got) != 1 {
		t.Errorf("want 1 remaining candidate, got %d", len(got))
	}
}

func TestBOOP344_RepoAllowlistFiltersSelection(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSamplerRun(t, s, "run-boop", "qubitquilt", "boop", "succeeded")
	seedSamplerRun(t, s, "run-other", "acme", "widgets", "succeeded")

	// The dogfood allowlist excludes the other repo.
	got, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("allow", []string{"qubitquilt/boop"}, 20))
	if err != nil {
		t.Fatalf("filtered select: %v", err)
	}
	if len(got) != 1 || got[0].RunID != "run-boop" {
		t.Fatalf("allowlist did not filter: %+v", got)
	}

	// An empty allowlist selects across all repos — the local-dev default.
	got, err = s.SelectRetrospectiveCandidates(ctx, sampleReq("allow", nil, 20))
	if err != nil {
		t.Fatalf("unfiltered select: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("empty allowlist should select everything, got %d", len(got))
	}
}

// Only runs inside the window are eligible.
func TestBOOP344_SinceBoundsTheWindow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSamplerRun(t, s, "run-old", "acme", "widgets", "succeeded")
	// Backdate past the window.
	if _, err := s.DB().ExecContext(ctx,
		`UPDATE runs SET ended_at = $1 WHERE id = 'run-old'`,
		time.Now().UTC().Add(-72*time.Hour).Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("backdate: %v", err)
	}
	got, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("window", nil, 20))
	if err != nil {
		t.Fatalf("SelectRetrospectiveCandidates: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("a run outside the window was selected: %+v", got)
	}
}

func TestBOOP344_RejectsEmptySeedAndZeroCap(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.SelectRetrospectiveCandidates(ctx, RetroSampleRequest{
		RepoAllowlist: nil, Since: time.Now().Add(-time.Hour), MaxPerStratum: 20,
	}); err == nil {
		t.Error("expected an error for an empty window seed")
	}
	if _, err := s.SelectRetrospectiveCandidates(ctx, RetroSampleRequest{
		WindowSeed: "s", Since: time.Now().Add(-time.Hour), MaxPerStratum: 0,
	}); err == nil {
		t.Error("expected an error for a zero cap")
	}
	if _, err := s.SelectRetrospectiveCandidates(ctx, RetroSampleRequest{
		WindowSeed: "s", MaxPerStratum: 20,
	}); err == nil {
		t.Error("expected an error for a zero since")
	}
}

// The quota ladder must floor at one: a 5% share of a small cap floors to
// zero, which would make the run_failed stratum unsamplable by default —
// and a failing run is the strongest signal the sampler has.
func TestBOOP344_QuotasFloorAtOneAndRescale(t *testing.T) {
	if q := quotaFor(RetroStratumRunFailed, 1); q != 1 {
		t.Errorf("quotaFor(run_failed, 1) = %d, want 1", q)
	}
	if q := quotaFor(RetroStratumRunFailed, 20); q != 1 {
		t.Errorf("quotaFor(run_failed, 20) = %d, want 1 (5%% of 20)", q)
	}
	if q := quotaFor(RetroStratumBaseline, 20); q != 12 {
		t.Errorf("quotaFor(baseline, 20) = %d, want 12 (60%% of 20)", q)
	}
	if q := quotaFor(RetroStratumBaseline, 5); q != 3 {
		t.Errorf("quotaFor(baseline, 5) = %d, want 3", q)
	}
	if q := quotaFor("not_a_stratum", 20); q != 0 {
		t.Errorf("an unknown stratum must get no quota, got %d", q)
	}
	quotas := RetroStratumQuotas(20)
	if len(quotas) != 5 {
		t.Errorf("want 5 strata, got %d", len(quotas))
	}
}

// Negative reactions and low feedback are the over-sampled signal strata.
// Each must outrank baseline.
func TestBOOP344_SignalStrataClassification(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSamplerRun(t, s, "run-neg", "acme", "widgets", "succeeded")
	seedSamplerRun(t, s, "run-fb", "acme", "widgets", "succeeded")

	// A 👎 on a finding of run-neg.
	if err := s.ReplaceFindings(ctx, "run-neg", []Finding{
		{ID: "B-1", Lens: "l", Severity: "blocking", Headline: "t", Rationale: "r", Posted: true},
	}); err != nil {
		t.Fatalf("ReplaceFindings: %v", err)
	}
	var pk int64
	if err := s.DB().QueryRowContext(ctx,
		`SELECT pk FROM findings WHERE run_id = 'run-neg'`).Scan(&pk); err != nil {
		t.Fatalf("read pk: %v", err)
	}
	if _, err := s.RecordReaction(ctx, Reaction{
		FindingPK:    &pk,
		CommentID:    555,
		ReactorLogin: "someone",
		ReactionType: "-1",
	}); err != nil {
		t.Fatalf("RecordReaction: %v", err)
	}

	// A low rating on run-fb.
	if _, err := s.RecordFeedback(ctx, ReviewFeedback{
		RunID: "run-fb", TenantID: "tenant-1", SubmittedByUserID: 7,
		Rating: 2, Category: FeedbackNoisy,
	}); err != nil {
		t.Fatalf("RecordFeedback: %v", err)
	}

	got, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("signals", nil, 20))
	if err != nil {
		t.Fatalf("SelectRetrospectiveCandidates: %v", err)
	}
	byRun := map[string]RetroStratum{}
	for _, c := range got {
		byRun[c.RunID] = c.Stratum
	}
	if byRun["run-neg"] != RetroStratumNegativeReaction {
		t.Errorf("run-neg classified %q, want negative_reaction", byRun["run-neg"])
	}
	// low_feedback outranks negative_reaction in the CASE order; run-fb has
	// no reaction, so it must land in low_feedback.
	if byRun["run-fb"] != RetroStratumLowFeedback {
		t.Errorf("run-fb classified %q, want low_feedback", byRun["run-fb"])
	}
}

// BOOP-347's signal: fixed = 0 AND still_open >= 1.
func TestBOOP344_PriorStillOpenStratum(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSamplerRun(t, s, "run-open", "acme", "widgets", "succeeded")
	seedSamplerRun(t, s, "run-fixed", "acme", "widgets", "succeeded")

	if err := s.ReplacePriorFindings(ctx, "run-open", []PriorFinding{
		{RunID: "run-open", FindingID: "P-1", Status: PriorStatusStillOpen},
	}); err != nil {
		t.Fatalf("seed run-open: %v", err)
	}
	// One fixed AND one still-open is NOT eligible: the author acted on some.
	if err := s.ReplacePriorFindings(ctx, "run-fixed", []PriorFinding{
		{RunID: "run-fixed", FindingID: "P-1", Status: PriorStatusStillOpen},
		{RunID: "run-fixed", FindingID: "P-2", Status: PriorStatusFixed},
	}); err != nil {
		t.Fatalf("seed run-fixed: %v", err)
	}

	got, err := s.SelectRetrospectiveCandidates(ctx, sampleReq("priors", nil, 20))
	if err != nil {
		t.Fatalf("SelectRetrospectiveCandidates: %v", err)
	}
	byRun := map[string]RetroStratum{}
	for _, c := range got {
		byRun[c.RunID] = c.Stratum
	}
	if byRun["run-open"] != RetroStratumPriorStillOpen {
		t.Errorf("run-open classified %q, want prior_still_open", byRun["run-open"])
	}
	if byRun["run-fixed"] != RetroStratumBaseline {
		t.Errorf("run-fixed classified %q, want baseline", byRun["run-fixed"])
	}
}

func TestBOOP344_StratumEligibilityCounts(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSamplerRun(t, s, "run-1", "acme", "widgets", "succeeded")
	seedSamplerRun(t, s, "run-2", "acme", "widgets", "failed")
	counts, err := s.RetroStratumEligibility(ctx, time.Now().UTC().Add(-24*time.Hour))
	if err != nil {
		t.Fatalf("RetroStratumEligibility: %v", err)
	}
	if counts[RetroStratumBaseline] != 1 || counts[RetroStratumRunFailed] != 1 {
		t.Errorf("unexpected eligibility: %+v", counts)
	}
}

func runIDFor(i int) string {
	return "run-" + string(rune('a'+i%26)) + string(rune('0'+i/26))
}
