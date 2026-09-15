package store

// BOOP-272: the tracked_prs store tests. The exit criterion:
// the review-status lifecycle (none → in_flight →
// reviewed/failed) lands on the right row, and the feed's
// filters + cursor pagination return the tenant's PRs
// newest-first.

import (
	"context"
	"strings"
	"testing"
	"time"
)

// upsertSeedTenant writes the tenants + runs rows the FKs
// need.
func upsertSeedTenant(t *testing.T, s *Store, id string) {
	t.Helper()
	if _, err := s.UpsertTenant(context.Background(), Tenant{
		ID: id, DisplayName: id, Plan: PlanSolo, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
}

func sampleTrackedPR(tenantID, owner, repo string, pr int, seenAt time.Time) TrackedPR {
	return TrackedPR{
		TenantID:     tenantID,
		Owner:        owner,
		Repo:         repo,
		PRNumber:     pr,
		HeadSHA:      "aaaaaaaaaaa",
		BaseSHA:      "bbbbbbbbbbb",
		AuthorLogin:  "alice",
		AuthorUserID: 4242,
		Title:        "Add the thing",
		State:        PRStateOpen,
		LastSeenAt:   seenAt,
	}
}

// Round trip: every column the webhook writes survives the
// insert + read.
func TestTrackedPR_UpsertRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	upsertSeedTenant(t, s, "acme")
	seen := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)

	got, err := s.UpsertTrackedPR(ctx, sampleTrackedPR("acme", "acme", "boop", 7, seen))
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if got.Owner != "acme" || got.Repo != "boop" || got.PRNumber != 7 {
		t.Errorf("key = %+v", got)
	}
	if got.HeadSHA != "aaaaaaaaaaa" || got.BaseSHA != "bbbbbbbbbbb" {
		t.Errorf("shas = %q/%q", got.HeadSHA, got.BaseSHA)
	}
	if got.AuthorLogin != "alice" || got.AuthorUserID != 4242 {
		t.Errorf("author = %q/%d", got.AuthorLogin, got.AuthorUserID)
	}
	if got.State != PRStateOpen {
		t.Errorf("state = %q", got.State)
	}
	if !got.LastSeenAt.Equal(seen) {
		t.Errorf("last_seen_at = %v, want %v", got.LastSeenAt, seen)
	}
	if got.ReviewStatus != PRReviewNone {
		t.Errorf("review_status = %q, want none", got.ReviewStatus)
	}
	if got.LastReviewRunID != "" {
		t.Errorf("last_review_run_id = %q, want empty", got.LastReviewRunID)
	}

	byGet, err := s.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if byGet.Title != "Add the thing" {
		t.Errorf("title = %q", byGet.Title)
	}
}

// A re-seen PR updates the descriptive columns but never
// touches the review pipeline's columns.
func TestTrackedPR_UpsertPreservesReviewState(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	upsertSeedTenant(t, s, "acme")
	if _, err := s.UpsertRun(ctx, sampleRun("boop-acme-boop-7-aaaaaaa", "acme", "boop", 7, "aaaaaaa", StatusRunning, time.Now().UTC())); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	if _, err := s.UpsertTrackedPR(ctx, sampleTrackedPR("acme", "acme", "boop", 7, time.Now().UTC())); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, PRReviewInFlight, "boop-acme-boop-7-aaaaaaa"); err != nil {
		t.Fatalf("mark in_flight: %v", err)
	}

	// The author pushes a new commit; the webhook re-sees
	// the PR with a new head SHA and title.
	updated := sampleTrackedPR("acme", "acme", "boop", 7, time.Now().UTC())
	updated.HeadSHA = "ccccccccccc"
	updated.Title = "Add the thing (v2)"
	updated.State = PRStateOpen
	if _, err := s.UpsertTrackedPR(ctx, updated); err != nil {
		t.Fatalf("re-upsert: %v", err)
	}

	got, err := s.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.HeadSHA != "ccccccccccc" || got.Title != "Add the thing (v2)" {
		t.Errorf("metadata did not update: %+v", got)
	}
	if got.ReviewStatus != PRReviewInFlight {
		t.Errorf("review_status = %q, want in_flight (upsert must not reset it)", got.ReviewStatus)
	}
	if got.LastReviewRunID != "boop-acme-boop-7-aaaaaaa" {
		t.Errorf("last_review_run_id = %q, want preserved", got.LastReviewRunID)
	}
}

// The write-path guards: keys, pr_number, state enum.
func TestTrackedPR_UpsertValidation(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	upsertSeedTenant(t, s, "acme")

	cases := []struct {
		name string
		p    TrackedPR
	}{
		{"empty tenant", TrackedPR{Owner: "a", Repo: "b", PRNumber: 1, State: PRStateOpen}},
		{"empty owner", TrackedPR{TenantID: "acme", Repo: "b", PRNumber: 1, State: PRStateOpen}},
		{"empty repo", TrackedPR{TenantID: "acme", Owner: "a", PRNumber: 1, State: PRStateOpen}},
		{"zero pr", TrackedPR{TenantID: "acme", Owner: "a", Repo: "b", State: PRStateOpen}},
		{"negative pr", TrackedPR{TenantID: "acme", Owner: "a", Repo: "b", PRNumber: -1, State: PRStateOpen}},
		{"bad state", TrackedPR{TenantID: "acme", Owner: "a", Repo: "b", PRNumber: 1, State: TrackedPRState("draft")}},
		{"unknown tenant", TrackedPR{TenantID: "ghost", Owner: "a", Repo: "b", PRNumber: 1, State: PRStateOpen}},
	}
	for _, tc := range cases {
		if _, err := s.UpsertTrackedPR(ctx, tc.p); err == nil {
			t.Errorf("%s: should fail", tc.name)
		}
	}
}

// The review pipeline's transitions: none → in_flight (with
// the run anchored) → reviewed; skipped; the guards.
func TestTrackedPR_MarkReviewStatus(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	upsertSeedTenant(t, s, "acme")
	if _, err := s.UpsertRun(ctx, sampleRun("boop-acme-boop-7-aaaaaaa", "acme", "boop", 7, "aaaaaaa", StatusRunning, time.Now().UTC())); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if _, err := s.UpsertTrackedPR(ctx, sampleTrackedPR("acme", "acme", "boop", 7, time.Now().UTC())); err != nil {
		t.Fatalf("upsert: %v", err)
	}

	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, PRReviewInFlight, "boop-acme-boop-7-aaaaaaa"); err != nil {
		t.Fatalf("mark in_flight: %v", err)
	}
	got, _ := s.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if got.ReviewStatus != PRReviewInFlight || got.LastReviewRunID != "boop-acme-boop-7-aaaaaaa" {
		t.Errorf("after in_flight: %+v", got)
	}

	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, PRReviewReviewed, "boop-acme-boop-7-aaaaaaa"); err != nil {
		t.Fatalf("mark reviewed: %v", err)
	}
	got, _ = s.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if got.ReviewStatus != PRReviewReviewed {
		t.Errorf("review_status = %q, want reviewed", got.ReviewStatus)
	}

	// Guards: bad status, missing row, unknown run (FK).
	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, TrackedPRReviewStatus("deferred"), ""); err == nil {
		t.Error("bad status should fail")
	}
	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 99, PRReviewReviewed, ""); !errIsUnknownTrackedPR(err) {
		t.Errorf("missing row: err = %v, want ErrUnknownTrackedPR", err)
	}
	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, PRReviewSkipped, "boop-ghost-ghost-9-9999999"); err == nil {
		t.Error("unknown run should fail on the FK")
	}
}

// The reconciler's completion path: by-run lookup, zero rows
// for runs that never anchored a PR, and the stale-completion
// shield (a newer review re-pointed last_review_run_id).
func TestTrackedPR_MarkByRun(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	upsertSeedTenant(t, s, "acme")
	if _, err := s.UpsertRun(ctx, sampleRun("boop-acme-boop-7-aaaaaaa", "acme", "boop", 7, "aaaaaaa", StatusRunning, time.Now().UTC())); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if _, err := s.UpsertRun(ctx, sampleRun("boop-acme-boop-8-ccccccc", "acme", "boop", 7, "ccccccc", StatusRunning, time.Now().UTC())); err != nil {
		t.Fatalf("seed run 2: %v", err)
	}
	if _, err := s.UpsertTrackedPR(ctx, sampleTrackedPR("acme", "acme", "boop", 7, time.Now().UTC())); err != nil {
		t.Fatalf("upsert: %v", err)
	}

	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, PRReviewInFlight, "boop-acme-boop-7-aaaaaaa"); err != nil {
		t.Fatalf("mark in_flight: %v", err)
	}

	n, err := s.MarkPRReviewStatusByRun(ctx, "boop-acme-boop-7-aaaaaaa", PRReviewReviewed)
	if err != nil || n != 1 {
		t.Fatalf("complete: rows=%d err=%v, want 1/nil", n, err)
	}
	got, _ := s.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if got.ReviewStatus != PRReviewReviewed {
		t.Errorf("review_status = %q, want reviewed", got.ReviewStatus)
	}

	// A second review of the same PR re-points the anchor.
	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, PRReviewInFlight, "boop-acme-boop-8-ccccccc"); err != nil {
		t.Fatalf("re-point: %v", err)
	}
	// The first run's completion arrives late; it must not
	// overwrite the newer in_flight state.
	n, err = s.MarkPRReviewStatusByRun(ctx, "boop-acme-boop-7-aaaaaaa", PRReviewFailed)
	if err != nil || n != 0 {
		t.Fatalf("stale completion: rows=%d err=%v, want 0/nil", n, err)
	}
	got, _ = s.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if got.ReviewStatus != PRReviewInFlight {
		t.Errorf("review_status = %q, stale completion overwrote it", got.ReviewStatus)
	}
	// The active run's completion still lands.
	if n, err := s.MarkPRReviewStatusByRun(ctx, "boop-acme-boop-8-ccccccc", PRReviewFailed); err != nil || n != 1 {
		t.Fatalf("active completion: rows=%d err=%v, want 1/nil", n, err)
	}

	// An unknown run matches nothing: 0 rows, no error.
	if n, err := s.MarkPRReviewStatusByRun(ctx, "boop-ghost-ghost-9-9999999", PRReviewFailed); err != nil || n != 0 {
		t.Errorf("unknown run: rows=%d err=%v, want 0/nil", n, err)
	}
	if _, err := s.MarkPRReviewStatusByRun(ctx, "", PRReviewFailed); err == nil {
		t.Error("empty run id should fail")
	}
	if _, err := s.MarkPRReviewStatusByRun(ctx, "boop-acme-boop-7-aaaaaaa", TrackedPRReviewStatus("bogus")); err == nil {
		t.Error("bad status should fail")
	}
}

// BOOP-272 exit criterion: the feed's filters + cursor
// pagination, newest-first by (last_seen_at, pr_number).
func TestTrackedPR_ListFiltersAndCursor(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	upsertSeedTenant(t, s, "acme")
	upsertSeedTenant(t, s, "other")
	if _, err := s.UpsertRun(ctx, sampleRun("boop-acme-boop-2-aaaaaaa", "acme", "boop", 2, "aaaaaaa", StatusRunning, time.Now().UTC())); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	base := time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)
	prs := []TrackedPR{
		{TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 1, State: PRStateMerged, LastSeenAt: base, Title: "oldest"},
		{TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 2, State: PRStateOpen, LastSeenAt: base.Add(time.Minute), Title: "the reviewed one", AuthorUserID: 4242, AuthorLogin: "alice"},
		{TenantID: "acme", Owner: "acme", Repo: "infra", PRNumber: 5, State: PRStateOpen, LastSeenAt: base.Add(2 * time.Minute), Title: "other repo", AuthorUserID: 4242, AuthorLogin: "alice"},
		{TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 9, State: PRStateClosed, LastSeenAt: base.Add(3 * time.Minute), Title: "closed one"},
		{TenantID: "other", Owner: "other", Repo: "repo", PRNumber: 3, State: PRStateOpen, LastSeenAt: base.Add(4 * time.Minute), Title: "other tenant"},
	}
	for _, p := range prs {
		if _, err := s.UpsertTrackedPR(ctx, p); err != nil {
			t.Fatalf("upsert %s#%d: %v", p.Repo, p.PRNumber, err)
		}
	}
	// Mark PR 2 reviewed through its run.
	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 2, PRReviewReviewed, "boop-acme-boop-2-aaaaaaa"); err != nil {
		t.Fatalf("mark: %v", err)
	}

	// Newest first across the whole tenant; the other
	// tenant's row is invisible.
	rows, next, err := s.ListTrackedPRs(ctx, "acme", TrackedPRFilter{}, "", 10)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if next != "" {
		t.Errorf("next = %q, want empty on a full page", next)
	}
	if len(rows) != 4 {
		t.Fatalf("rows = %d, want 4", len(rows))
	}
	wantOrder := []int{9, 5, 2, 1}
	for i, pr := range wantOrder {
		if rows[i].PRNumber != pr {
			t.Errorf("rows[%d].pr = %d, want %d (newest-first)", i, rows[i].PRNumber, pr)
		}
	}

	// "mine": author filter.
	rows, _, err = s.ListTrackedPRs(ctx, "acme", TrackedPRFilter{AuthorUserID: 4242}, "", 10)
	if err != nil {
		t.Fatalf("list mine: %v", err)
	}
	if len(rows) != 2 || rows[0].PRNumber != 5 || rows[1].PRNumber != 2 {
		t.Errorf("mine = %+v", rows)
	}

	// Repo filter.
	rows, _, err = s.ListTrackedPRs(ctx, "acme", TrackedPRFilter{Repo: "boop"}, "", 10)
	if err != nil {
		t.Fatalf("list repo: %v", err)
	}
	if len(rows) != 3 {
		t.Errorf("repo rows = %d, want 3", len(rows))
	}

	// Review-status filter.
	rows, _, err = s.ListTrackedPRs(ctx, "acme", TrackedPRFilter{ReviewStatus: PRReviewReviewed}, "", 10)
	if err != nil {
		t.Fatalf("list reviewed: %v", err)
	}
	if len(rows) != 1 || rows[0].PRNumber != 2 {
		t.Errorf("reviewed rows = %+v", rows)
	}

	// Window filter.
	rows, _, err = s.ListTrackedPRs(ctx, "acme", TrackedPRFilter{
		From: base.Add(90 * time.Second), To: base.Add(150 * time.Second),
	}, "", 10)
	if err != nil {
		t.Fatalf("list window: %v", err)
	}
	if len(rows) != 1 || rows[0].PRNumber != 5 {
		t.Errorf("window rows = %+v", rows)
	}

	// Cursor pagination: two per page through the tenant's
	// four rows.
	var seen []int
	cursor := ""
	for page := 0; page < 10; page++ {
		rows, next, err := s.ListTrackedPRs(ctx, "acme", TrackedPRFilter{}, cursor, 2)
		if err != nil {
			t.Fatalf("page %d: %v", page, err)
		}
		for _, p := range rows {
			seen = append(seen, p.PRNumber)
		}
		if next == "" {
			break
		}
		cursor = next
	}
	wantCursorOrder := []int{9, 5, 2, 1}
	if len(seen) != len(wantCursorOrder) {
		t.Fatalf("seen = %v, want %v", seen, wantCursorOrder)
	}
	for i := range seen {
		if seen[i] != wantCursorOrder[i] {
			t.Errorf("seen[%d] = %d, want %d", i, seen[i], wantCursorOrder[i])
		}
	}

	// A malformed cursor errors rather than returning an
	// empty page.
	if _, _, err := s.ListTrackedPRs(ctx, "acme", TrackedPRFilter{}, "garbage", 10); err == nil {
		t.Error("malformed cursor should fail")
	}
	if _, _, err := s.ListTrackedPRs(ctx, "acme", TrackedPRFilter{}, "2026-09-01T12:00:00Z|not-a-number", 10); err == nil {
		t.Error("non-numeric cursor tail should fail")
	}
	if _, _, err := s.ListTrackedPRs(ctx, "", TrackedPRFilter{}, "", 10); err == nil {
		t.Error("empty tenant should fail")
	}
	if _, _, err := s.ListTrackedPRs(ctx, "acme", TrackedPRFilter{ReviewStatus: TrackedPRReviewStatus("bogus")}, "", 10); err == nil {
		t.Error("bad review_status filter should fail")
	}
}

// The run FK: a completed run's retention prune sets the
// tracked PR's anchor back to NULL without touching the
// status (the review happened; the run row is gone).
func TestTrackedPR_RunPruneSetsAnchorNull(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	upsertSeedTenant(t, s, "acme")
	// The run starts old enough to fall inside the prune
	// window (PruneRuns takes a retention duration).
	if _, err := s.UpsertRun(ctx, sampleRun("boop-acme-boop-7-aaaaaaa", "acme", "boop", 7, "aaaaaaa", StatusSucceeded, time.Now().UTC().Add(-48*time.Hour))); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if _, err := s.UpsertTrackedPR(ctx, sampleTrackedPR("acme", "acme", "boop", 7, time.Now().UTC())); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if err := s.MarkPRReviewStatus(ctx, "acme", "acme", "boop", 7, PRReviewReviewed, "boop-acme-boop-7-aaaaaaa"); err != nil {
		t.Fatalf("mark: %v", err)
	}
	if _, err := s.PruneRuns(ctx, 24 * time.Hour); err != nil {
		t.Fatalf("prune: %v", err)
	}
	got, err := s.GetTrackedPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.LastReviewRunID != "" {
		t.Errorf("last_review_run_id = %q, want cleared by the prune", got.LastReviewRunID)
	}
	if got.ReviewStatus != PRReviewReviewed {
		t.Errorf("review_status = %q, want preserved", got.ReviewStatus)
	}
}

func errIsUnknownTrackedPR(err error) bool {
	return err != nil && (err == ErrUnknownTrackedPR || strings.Contains(err.Error(), "unknown tracked_pr"))
}
