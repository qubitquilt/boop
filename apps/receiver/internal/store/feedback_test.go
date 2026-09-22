package store

// BOOP-271: the review_feedback store tests. The exit
// criterion: a recorded row lands with the right finding_pks
// linked, ListFeedbackByUser returns the user's history
// newest-first, and FeedbackRollupByLens returns the per-lens
// category counts over the window.

import (
	"context"
	"errors"
	"testing"
	"time"
)

// seedFeedbackRun writes the tenant + run the FKs need, plus
// findings to link against, and returns the finding pks.
func seedFeedbackRun(t *testing.T, s *Store, tenantID, runID string) map[string]int64 {
	t.Helper()
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{ID: tenantID, DisplayName: tenantID, Plan: PlanSolo}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	run := sampleRun(runID, tenantID, "boop", 1, "aaaaaaa", StatusSucceeded, time.Now().UTC())
	run.TenantID = tenantID
	if _, err := s.UpsertRun(ctx, run); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	// Three findings across two lenses: two code-quality
	// (pk A and C) and one regression-hunter (pk B). The
	// rollup's distinct-event counting needs this shape.
	findings := []Finding{
		{ID: "f1", RunID: runID, Lens: "code-quality", Severity: "follow-up", Headline: "cq one", Rationale: "cq one rationale"},
		{ID: "f2", RunID: runID, Lens: "regression-hunter", Severity: "blocking", Headline: "rh one", Rationale: "rh one rationale"},
		{ID: "f3", RunID: runID, Lens: "code-quality", Severity: "optional", Headline: "cq two", Rationale: "cq two rationale"},
	}
	if err := s.ReplaceFindings(ctx, runID, findings); err != nil {
		t.Fatalf("seed findings: %v", err)
	}
	rows, err := s.ListFindings(ctx, runID)
	if err != nil {
		t.Fatalf("list findings: %v", err)
	}
	pks := make(map[string]int64, len(rows))
	for _, f := range rows {
		pks[f.ID] = f.PK
	}
	return pks
}

// BOOP-271: a recorded row lands with a store-minted UUID id,
// the stamped timestamp, and the finding links intact.
func TestRecordFeedback_RoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	pks := seedFeedbackRun(t, s, "acme", "boop-acme-boop-1-aaaaaaa")

	got, err := s.RecordFeedback(ctx, ReviewFeedback{
		RunID:             "boop-acme-boop-1-aaaaaaa",
		TenantID:          "acme",
		SubmittedByUserID: 4242,
		Rating:            2,
		Category:          FeedbackWrong,
		Comment:           "flagged a deliberate tradeoff",
		FindingPKs:        []int64{pks["f1"], pks["f3"]},
	})
	if err != nil {
		t.Fatalf("record: %v", err)
	}
	if len(got.ID) != 36 || got.ID[8] != '-' {
		t.Errorf("id = %q, want a UUID", got.ID)
	}
	if got.CreatedAt.IsZero() {
		t.Error("created_at not stamped")
	}

	rows, err := s.ListFeedbackForRun(ctx, "boop-acme-boop-1-aaaaaaa")
	if err != nil {
		t.Fatalf("list for run: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	f := rows[0]
	if f.ID != got.ID || f.Category != FeedbackWrong || f.Rating != 2 {
		t.Errorf("row = %+v", f)
	}
	if len(f.FindingPKs) != 2 {
		t.Fatalf("finding_pks = %v, want the two linked pks", f.FindingPKs)
	}
	linked := map[int64]bool{pks["f1"]: true, pks["f3"]: true}
	for _, pk := range f.FindingPKs {
		if !linked[pk] {
			t.Errorf("finding_pk %d unexpected", pk)
		}
	}
}

// Run-level feedback with no linked findings stores SQL NULL
// and reads back as a nil slice.
func TestRecordFeedback_NoFindingsLinked(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedFeedbackRun(t, s, "acme", "boop-acme-boop-1-aaaaaaa")

	if _, err := s.RecordFeedback(ctx, ReviewFeedback{
		RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme",
		SubmittedByUserID: 777, Rating: 5, Category: FeedbackOther,
	}); err != nil {
		t.Fatalf("record: %v", err)
	}
	rows, err := s.ListFeedbackForRun(ctx, "boop-acme-boop-1-aaaaaaa")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 || rows[0].FindingPKs != nil {
		t.Errorf("rows = %+v, want one row with nil finding_pks", rows)
	}
	if rows[0].Comment != "" {
		t.Errorf("comment = %q, want empty", rows[0].Comment)
	}
}

// The write-path guards: rating bounds, the closed category
// set, the required identity fields.
func TestRecordFeedback_Validation(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedFeedbackRun(t, s, "acme", "boop-acme-boop-1-aaaaaaa")

	cases := []struct {
		name string
		f    ReviewFeedback
	}{
		{"empty run", ReviewFeedback{TenantID: "acme", SubmittedByUserID: 1, Rating: 3, Category: FeedbackOther}},
		{"empty tenant", ReviewFeedback{RunID: "boop-acme-boop-1-aaaaaaa", SubmittedByUserID: 1, Rating: 3, Category: FeedbackOther}},
		{"zero user", ReviewFeedback{RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme", Rating: 3, Category: FeedbackOther}},
		{"rating low", ReviewFeedback{RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme", SubmittedByUserID: 1, Rating: 0, Category: FeedbackOther}},
		{"rating high", ReviewFeedback{RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme", SubmittedByUserID: 1, Rating: 6, Category: FeedbackOther}},
		{"bad category", ReviewFeedback{RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme", SubmittedByUserID: 1, Rating: 3, Category: FeedbackCategory("meh")}},
	}
	for _, tc := range cases {
		if _, err := s.RecordFeedback(ctx, tc.f); err == nil {
			t.Errorf("%s: should fail", tc.name)
		}
	}
}

// The FKs fire: unknown run, unknown tenant. And the
// by-index FK on finding pks refuses dangling references.
func TestRecordFeedback_FKRejections(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	pks := seedFeedbackRun(t, s, "acme", "boop-acme-boop-1-aaaaaaa")

	if _, err := s.RecordFeedback(ctx, ReviewFeedback{
		RunID: "boop-ghost-ghost-9-9999999", TenantID: "acme",
		SubmittedByUserID: 1, Rating: 3, Category: FeedbackOther,
	}); err == nil {
		t.Error("unknown run should fail on the FK")
	}
	if _, err := s.RecordFeedback(ctx, ReviewFeedback{
		RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "ghost",
		SubmittedByUserID: 1, Rating: 3, Category: FeedbackOther,
	}); err == nil {
		t.Error("unknown tenant should fail on the FK")
	}
	if _, err := s.RecordFeedback(ctx, ReviewFeedback{
		RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme",
		SubmittedByUserID: 1, Rating: 3, Category: FeedbackWrong,
		FindingPKs: []int64{pks["f1"], 999999},
	}); err == nil {
		t.Error("dangling finding pk should fail")
	} else if !errors.Is(err, err) {
		t.Fatal("unreachable")
	}
}

// BOOP-271 exit criterion: ListFeedbackByUser returns the
// user's history newest-first, paginated, isolated per user.
func TestListFeedbackByUser(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	pks := seedFeedbackRun(t, s, "acme", "boop-acme-boop-1-aaaaaaa")

	// Five rows for user 4242 (spread over a few
	// milliseconds so the ordering is deterministic), two
	// for user 777.
	ids := make([]string, 0, 5)
	for i := 0; i < 5; i++ {
		f, err := s.RecordFeedback(ctx, ReviewFeedback{
			RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme",
			SubmittedByUserID: 4242, Rating: 3, Category: FeedbackNoisy,
			FindingPKs: []int64{pks["f1"]},
		})
		if err != nil {
			t.Fatalf("record %d: %v", i, err)
		}
		ids = append(ids, f.ID)
		time.Sleep(2 * time.Millisecond)
	}
	time.Sleep(2 * time.Millisecond)
	if _, err := s.RecordFeedback(ctx, ReviewFeedback{
		RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme",
		SubmittedByUserID: 777, Rating: 1, Category: FeedbackWrong,
	}); err != nil {
		t.Fatalf("record 777: %v", err)
	}
	if _, err := s.RecordFeedback(ctx, ReviewFeedback{
		RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme",
		SubmittedByUserID: 777, Rating: 2, Category: FeedbackMissed,
	}); err != nil {
		t.Fatalf("record 777b: %v", err)
	}

	// Page through user 4242's history two at a time.
	var seen []string
	cursor := ""
	for page := 0; page < 10; page++ {
		rows, next, err := s.ListFeedbackByUser(ctx, ReviewFeedbackFilter{UserID: 4242, Cursor: cursor, Limit: 2})
		if err != nil {
			t.Fatalf("page %d: %v", page, err)
		}
		for _, f := range rows {
			seen = append(seen, f.ID)
		}
		if next == "" {
			break
		}
		cursor = next
	}
	if len(seen) != 5 {
		t.Fatalf("seen = %d, want 5", len(seen))
	}
	// Newest first: the reverse of insertion order.
	for i, id := range seen {
		if id != ids[len(ids)-1-i] {
			t.Errorf("seen[%d] = %s, want %s (newest-first)", i, id, ids[len(ids)-1-i])
		}
	}

	// User 777 sees only their two rows.
	rows, _, err := s.ListFeedbackByUser(ctx, ReviewFeedbackFilter{UserID: 777})
	if err != nil {
		t.Fatalf("list 777: %v", err)
	}
	if len(rows) != 2 {
		t.Errorf("rows = %d, want 2", len(rows))
	}
	if rows[0].Category != FeedbackMissed || rows[1].Category != FeedbackWrong {
		t.Errorf("777 order = [%s, %s], want newest-first", rows[0].Category, rows[1].Category)
	}

	// A malformed cursor is an error, not an empty page.
	if _, _, err := s.ListFeedbackByUser(ctx, ReviewFeedbackFilter{UserID: 4242, Cursor: "garbage"}); err == nil {
		t.Error("malformed cursor should fail")
	}
}

// BOOP-271 exit criterion: FeedbackRollupByLens returns the
// per-lens category counts over the window, joining through
// the finding links. Distinct-event counting: one event
// linking two findings of the same lens counts once for that
// lens; run-level feedback (no links) and other tenants stay
// out.
func TestFeedbackRollupByLens(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	pks := seedFeedbackRun(t, s, "acme", "boop-acme-boop-1-aaaaaaa")

	link := func(cat FeedbackCategory, pksArr []int64, user int64) {
		t.Helper()
		if _, err := s.RecordFeedback(ctx, ReviewFeedback{
			RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme",
			SubmittedByUserID: user, Rating: 2, Category: cat, FindingPKs: pksArr,
		}); err != nil {
			t.Fatalf("record %s: %v", cat, err)
		}
	}
	link(FeedbackWrong, []int64{pks["f1"]}, 1)                  // code-quality: wrong
	link(FeedbackNoisy, []int64{pks["f1"], pks["f3"]}, 2)       // code-quality: noisy (once, despite two links)
	link(FeedbackMissed, []int64{pks["f2"]}, 3)                 // regression-hunter: missed
	link(FeedbackOutdated, []int64{pks["f2"]}, 3)               // regression-hunter: outdated
	link(FeedbackOther, nil, 4)                                 // run-level: no lens attribution
	seedFeedbackRun(t, s, "other", "boop-other-repo-1-ccccccc") // second tenant
	if _, err := s.RecordFeedback(ctx, ReviewFeedback{
		RunID: "boop-other-repo-1-ccccccc", TenantID: "other",
		SubmittedByUserID: 1, Rating: 1, Category: FeedbackWrong,
		FindingPKs: func() []int64 {
			rows, err := s.ListFindings(ctx, "boop-other-repo-1-ccccccc")
			if err != nil || len(rows) == 0 {
				t.Fatalf("list other findings: %v (%d rows)", err, len(rows))
			}
			return []int64{rows[0].PK}
		}(),
	}); err != nil {
		t.Fatalf("record other: %v", err)
	}
	// An acme row aged out of the window (created_at pushed
	// back 60 days by direct update — RecordFeedback stamps
	// now, the window filter is what the test exercises).
	old, err := s.RecordFeedback(ctx, ReviewFeedback{
		RunID: "boop-acme-boop-1-aaaaaaa", TenantID: "acme",
		SubmittedByUserID: 5, Rating: 1, Category: FeedbackWrong,
		FindingPKs: []int64{pks["f1"]},
	})
	if err != nil {
		t.Fatalf("record old: %v", err)
	}
	if _, err := s.db.ExecContext(ctx,
		`UPDATE review_feedback SET created_at = $1 WHERE id = $2`,
		time.Now().UTC().Add(-60*24*time.Hour).Format(time.RFC3339Nano), old.ID,
	); err != nil {
		t.Fatalf("age row: %v", err)
	}

	since := time.Now().UTC().Add(-30 * 24 * time.Hour)
	got, err := s.FeedbackRollupByLens(ctx, "acme", since)
	if err != nil {
		t.Fatalf("rollup: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("rows = %d, want 2 (code-quality, regression-hunter): %+v", len(got), got)
	}
	// Ordered by total descending.
	if got[0].Lens != "code-quality" || got[1].Lens != "regression-hunter" {
		t.Errorf("order = [%s, %s]", got[0].Lens, got[1].Lens)
	}
	cq, rh := got[0], got[1]
	if cq.WrongCount != 1 || cq.NoisyCount != 1 || cq.MissedCount != 0 || cq.Total != 2 {
		t.Errorf("code-quality rollup = %+v", cq)
	}
	if rh.MissedCount != 1 || rh.OutdatedCount != 1 || rh.WrongCount != 0 || rh.Total != 2 {
		t.Errorf("regression-hunter rollup = %+v", rh)
	}
}

// ListFeedbackForRun orders newest-first and a run with no
// feedback returns an empty (non-nil-safe) page.
func TestListFeedbackForRun_Empty(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedFeedbackRun(t, s, "acme", "boop-acme-boop-1-aaaaaaa")
	rows, err := s.ListFeedbackForRun(ctx, "boop-acme-boop-1-aaaaaaa")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 0 {
		t.Errorf("rows = %d, want 0", len(rows))
	}
	if _, err := s.ListFeedbackForRun(ctx, ""); err == nil {
		t.Error("empty run_id should fail")
	}
}
