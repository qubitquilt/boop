package store

// BOOP-373: the PR detail reads — runs off the BOOP-372 index,
// telemetry + findings rollups across a PR's runs, the GitHub
// fact stamp, and the first_reviewed_at stamp the review
// pipeline owns.

import (
	"context"
	"testing"
	"time"
)

func seedPRDetailFixture(t *testing.T, s *Store) {
	t.Helper()
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := s.UpsertPR(ctx, PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Title: "Add the thing", State: PRStateOpen,
		AuthorLogin: "alice", AuthorUserID: 4242,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	for i, runID := range []string{"run-old", "run-new"} {
		at := time.Now().UTC().Add(-time.Duration(2-i) * time.Hour)
		ended := at.Add(90 * time.Second)
		if _, err := s.UpsertRun(ctx, Run{
			ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
			CommitSHA: "abc1234", Status: StatusSucceeded,
			StartedAt: at, EndedAt: &ended,
			CreatedAt: at, UpdatedAt: at, TenantID: "acme",
		}); err != nil {
			t.Fatalf("seed run %s: %v", runID, err)
		}
		if err := s.RecordTelemetry(ctx, Telemetry{
			RunID: runID, Model: "test-model", Provider: "openrouter",
			InputTokens: int64(100 * (i + 1)), OutputTokens: int64(50 * (i + 1)),
			TotalTokens: int64(150 * (i + 1)),
			CostUSD:     0.01 * float64(i+1), StepCount: 5,
			RecordedAt: at,
		}); err != nil {
			t.Fatalf("seed telemetry %s: %v", runID, err)
		}
	}
	// A run on a different PR: must stay out of every PR-7 read.
	at := time.Now().UTC()
	if _, err := s.UpsertRun(ctx, Run{
		ID: "run-other-pr", Owner: "acme", Repo: "boop", PRNumber: 8,
		CommitSHA: "def5678", Status: StatusRunning,
		StartedAt: at, CreatedAt: at, UpdatedAt: at, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed other-pr run: %v", err)
	}
}

func TestPRDetail_RunsForPR(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRDetailFixture(t, s)

	runs, err := s.ListRunsForPR(ctx, "acme", "acme", "boop", 7, 200)
	if err != nil {
		t.Fatalf("list runs for pr: %v", err)
	}
	if len(runs) != 2 {
		t.Fatalf("runs = %d, want 2 (the other PR's run stays out)", len(runs))
	}
	// Newest first — run-new started later.
	if runs[0].Run.ID != "run-new" || runs[1].Run.ID != "run-old" {
		t.Errorf("order = [%s, %s], want [run-new, run-old]", runs[0].Run.ID, runs[1].Run.ID)
	}
	// The telemetry join rides along.
	if runs[0].Telemetry.CostUSD != 0.02 || runs[1].Telemetry.CostUSD != 0.01 {
		t.Errorf("telemetry join missing: %+v", runs)
	}
}

func TestPRDetail_TelemetryRollup(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRDetailFixture(t, s)

	rollup, err := s.PRTelemetryRollup(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("telemetry rollup: %v", err)
	}
	if rollup.RunCount != 2 || rollup.SuccessCount != 2 {
		t.Errorf("counts = %d/%d, want 2/2", rollup.RunCount, rollup.SuccessCount)
	}
	if rollup.CostUSD < 0.0299 || rollup.CostUSD > 0.0301 {
		t.Errorf("cost = %v, want ~0.03", rollup.CostUSD)
	}
	if rollup.InputTokens != 300 || rollup.OutputTokens != 150 || rollup.TotalTokens != 450 {
		t.Errorf("tokens = %d/%d/%d, want 300/150/450", rollup.InputTokens, rollup.OutputTokens, rollup.TotalTokens)
	}
	// Wall clock: each run's derived duration is 90s → 180000ms.
	if rollup.WallClockMS != 180000 {
		t.Errorf("wall_clock_ms = %d, want 180000 (derived from ended_at - started_at)", rollup.WallClockMS)
	}
	if rollup.FirstStartedAt == nil || rollup.LastEndedAt == nil {
		t.Errorf("window anchors missing: %+v", rollup)
	}
	// The other PR's running rollup: no telemetry yet, still counts.
	empty, err := s.PRTelemetryRollup(ctx, "acme", "acme", "boop", 8)
	if err != nil {
		t.Fatalf("empty rollup: %v", err)
	}
	if empty.RunCount != 1 || empty.CostUSD != 0 || empty.WallClockMS != 0 {
		t.Errorf("empty-pr rollup = %+v, want run_count 1 with zero telemetry", empty)
	}
}

func TestPRDetail_FindingsRollupAndOpenList(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRDetailFixture(t, s)

	fp := func(seed string) string { return PRFindingFingerprint("lens", "p.go", int64(len(seed)), seed) }
	f1 := "first"
	f2 := "second"
	f3 := "third"
	for _, seed := range []string{f1, f2, f3} {
		if _, err := s.UpsertPRFinding(ctx, PRFinding{
			TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
			Fingerprint: fp(seed), Lens: "economy", Severity: "high",
			Headline: seed, FirstSeenRunID: "run-old", LastSeenRunID: "run-old",
		}); err != nil {
			t.Fatalf("seed finding %s: %v", seed, err)
		}
	}
	if err := s.MarkPRFindingResolved(ctx, "acme", "acme", "boop", 7, fp(f3), "run-new"); err != nil {
		t.Fatalf("resolve: %v", err)
	}

	rollup, err := s.PRFindingsRollup(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("findings rollup: %v", err)
	}
	if rollup.ByState["open"] != 2 || rollup.ByState["resolved"] != 1 {
		t.Errorf("by_state = %v, want open=2 resolved=1", rollup.ByState)
	}
	if rollup.BySeverity["high"] != 3 {
		t.Errorf("by_severity = %v, want high=3", rollup.BySeverity)
	}
	open, err := s.ListOpenPRFindings(ctx, "acme", "acme", "boop", 7, 200)
	if err != nil {
		t.Fatalf("open list: %v", err)
	}
	if len(open) != 2 {
		t.Errorf("open findings = %d, want 2", len(open))
	}
}

func TestPRDetail_StampGitHubFacts(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRDetailFixture(t, s)

	before, err := s.GetPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("pr read: %v", err)
	}
	draft := true
	mergeable := false
	zero := 0
	fetched := time.Date(2026, 10, 11, 12, 0, 0, 0, time.UTC)
	err = s.StampPRGitHubFacts(ctx, "acme", "acme", "boop", 7, PRGitHubFacts{
		Body: "the body", Draft: &draft, Mergeable: &mergeable,
		MergeableState: "clean", Additions: &zero, Deletions: &zero,
		ChangedFiles: &zero, Commits: &zero, ReviewComments: &zero,
		Labels:             []string{},
		RequestedReviewers: []string{"bob"},
		AuthorAssociation:  "MEMBER",
		GitHubUpdatedAt:    &fetched,
	})
	if err != nil {
		t.Fatalf("stamp: %v", err)
	}
	after, err := s.GetPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("pr read after stamp: %v", err)
	}
	// The stamp writes the facts and nothing else.
	if after.Body != "the body" || after.Draft == nil || !*after.Draft ||
		after.Mergeable == nil || *after.Mergeable || after.MergeableState != "clean" {
		t.Errorf("facts did not land: %+v", after)
	}
	// A zero count is a fetched fact, not NULL.
	if after.Additions == nil || *after.Additions != 0 {
		t.Errorf("additions = %+v, want a real 0", after.Additions)
	}
	if len(after.RequestedReviewers) != 1 || after.RequestedReviewers[0] != "bob" {
		t.Errorf("reviewers = %v, want [bob]", after.RequestedReviewers)
	}
	// Empty labels are a fetched fact (non-nil empty), nil never stamped.
	if after.Labels == nil || len(after.Labels) != 0 {
		t.Errorf("labels = %v, want an empty non-nil slice", after.Labels)
	}
	if !after.LastSeenAt.Equal(before.LastSeenAt) {
		t.Errorf("stamp moved last_seen_at: %v -> %v", before.LastSeenAt, after.LastSeenAt)
	}
	if after.Title != before.Title || after.AuthorLogin != before.AuthorLogin {
		t.Errorf("stamp overwrote webhook-owned columns: %+v", after)
	}
	if after.GitHubUpdatedAt == nil || !after.GitHubUpdatedAt.Equal(fetched) {
		t.Errorf("github_updated_at = %+v, want the fetched stamp", after.GitHubUpdatedAt)
	}

	// A second stamp overwrites (the newest fetch wins).
	draft = false
	fetched2 := fetched.Add(time.Hour)
	if err := s.StampPRGitHubFacts(ctx, "acme", "acme", "boop", 7, PRGitHubFacts{
		Draft: &draft, GitHubUpdatedAt: &fetched2,
	}); err != nil {
		t.Fatalf("second stamp: %v", err)
	}
	after2, _ := s.GetPR(ctx, "acme", "acme", "boop", 7)
	if after2.Draft == nil || *after2.Draft {
		t.Errorf("second stamp did not overwrite draft")
	}

	if err := s.StampPRGitHubFacts(ctx, "acme", "acme", "boop", 99, PRGitHubFacts{}); err != ErrUnknownPR {
		t.Errorf("stamp unknown pr: err = %v, want ErrUnknownPR", err)
	}
}

func TestPRDetail_FirstReviewedAtStampsOnce(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRDetailFixture(t, s)

	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, PRReviewInFlight, "run-old"); err != nil {
		t.Fatalf("mark in_flight: %v", err)
	}
	mid, _ := s.GetPR(ctx, "acme", "acme", "boop", 7)
	if mid.FirstReviewedAt != nil {
		t.Errorf("in_flight must not stamp first_reviewed_at: %+v", mid.FirstReviewedAt)
	}
	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, PRReviewReviewed, "run-old"); err != nil {
		t.Fatalf("mark reviewed: %v", err)
	}
	after, _ := s.GetPR(ctx, "acme", "acme", "boop", 7)
	if after.FirstReviewedAt == nil {
		t.Fatal("first reviewed did not stamp")
	}
	// A later review does not move it.
	time.Sleep(10 * time.Millisecond)
	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, PRReviewReviewed, "run-new"); err != nil {
		t.Fatalf("mark reviewed again: %v", err)
	}
	final, _ := s.GetPR(ctx, "acme", "acme", "boop", 7)
	if !final.FirstReviewedAt.Equal(*after.FirstReviewedAt) {
		t.Errorf("first_reviewed_at moved: %v -> %v", after.FirstReviewedAt, final.FirstReviewedAt)
	}
}
