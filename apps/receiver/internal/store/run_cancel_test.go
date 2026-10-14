package store

// BOOP-143: the cancel mechanics at the store level. The
// request write never touches status (the reconciler owns the
// transition); MarkCanceledRuns moves pending/running rows to
// `canceled` and releases the tracked-PR anchor; the orphan
// pass skips cancel-requested rows so a deleted Job's run is
// never labeled a failure; and the daily-cap counter excludes
// canceled runs (maintainer decision: cap-exempt).

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestRequestRunCancel_States(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "Acme", Plan: PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, Run{
		ID: "boop-a-run-aaaaaaa", Owner: "acme", Repo: "b", PRNumber: 1,
		CommitSHA: "aaaaaaa", Status: StatusRunning, StartedAt: now, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed running: %v", err)
	}
	if _, err := st.UpsertRun(ctx, Run{
		ID: "boop-a-done-bbbbbbb", Owner: "acme", Repo: "b", PRNumber: 2,
		CommitSHA: "bbbbbbb", Status: StatusSucceeded, StartedAt: now, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed done: %v", err)
	}

	// A running run accepts the request; status is untouched.
	r, err := st.RequestRunCancel(ctx, "boop-a-run-aaaaaaa", "github:9090")
	if err != nil {
		t.Fatalf("request cancel: %v", err)
	}
	if r.Status != StatusRunning {
		t.Errorf("status after request = %q, want running (the reconciler owns the transition)", r.Status)
	}
	if r.CancelRequestedAt == nil {
		t.Errorf("cancel_requested_at not recorded")
	}
	if r.CancelRequestedBy != "github:9090" {
		t.Errorf("cancel_requested_by = %q", r.CancelRequestedBy)
	}

	// A terminal run is not cancelable — the request lost the
	// race with the run's own completion (the favorable
	// resolution) — and returns the fresh row for the 409.
	if _, err := st.RequestRunCancel(ctx, "boop-a-done-bbbbbbb", "github:9090"); !errors.Is(err, ErrNotCancelable) {
		t.Errorf("terminal cancel err = %v, want ErrNotCancelable", err)
	}

	// Unknown run → ErrUnknownRun.
	if _, err := st.RequestRunCancel(ctx, "boop-a-nope-zzzzzzz", "github:9090"); !errors.Is(err, ErrUnknownRun) {
		t.Errorf("unknown run err = %v, want ErrUnknownRun", err)
	}
}

func TestMarkCanceledRuns_TransitionsAndReleasesAnchor(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "Acme", Plan: PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, Run{
		ID: "boop-a-run-aaaaaaa", Owner: "acme", Repo: "b", PRNumber: 1,
		CommitSHA: "aaaaaaa", Status: StatusRunning, StartedAt: now, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	// The PR anchor: in_flight on this run. UpsertPR creates the
	// row; MarkPRReviewStatus is what stamps the in-flight anchor
	// (review_status + last_review_run_id).
	if _, err := st.UpsertPR(ctx, PR{
		TenantID: "acme", Owner: "acme", Repo: "b", PRNumber: 1,
		State: PRStateOpen,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	if err := st.MarkPRReviewStatus(ctx, "acme", "acme", "b", 1, PRReviewInFlight, "boop-a-run-aaaaaaa"); err != nil {
		t.Fatalf("seed pr review status: %v", err)
	}
	if _, err := st.RequestRunCancel(ctx, "boop-a-run-aaaaaaa", "github:9090"); err != nil {
		t.Fatalf("request cancel: %v", err)
	}

	if _, err := st.MarkCanceledRuns(ctx); err != nil {
		t.Fatalf("mark canceled: %v", err)
	}
	r, err := st.GetRun(ctx, "boop-a-run-aaaaaaa")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if r.Status != StatusCanceled {
		t.Errorf("status = %q, want canceled", r.Status)
	}
	if r.EndedAt == nil {
		t.Errorf("canceled run must carry ended_at")
	}
	if r.Error == "" || !strings.Contains(r.Error, "canceled") {
		t.Errorf("error = %q, want the canceled note", r.Error)
	}
	// The anchor is released: the PR did not complete.
	tp, err := st.GetPR(ctx, "acme", "acme", "b", 1)
	if err != nil {
		t.Fatalf("get pr: %v", err)
	}
	if tp.ReviewStatus != PRReviewNone {
		t.Errorf("review_status = %q, want none (a canceled review did not complete)", tp.ReviewStatus)
	}

	// Idempotent: a second pass transitions nothing new.
	n2, err := st.MarkCanceledRuns(ctx)
	if err != nil {
		t.Fatalf("second pass: %v", err)
	}
	if n2 != 1 {
		t.Errorf("second pass count = %d, want 1 (the same row, already canceled)", n2)
	}
}

func TestMarkOrphanedRuns_SkipsCancelRequested(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "Acme", Plan: PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC()
	old := now.Add(-2 * time.Hour)
	// Two running runs past the orphan grace: one cancel-
	// requested, one not.
	for _, tc := range []struct {
		id      string
		request bool
	}{
		{"boop-a-canc-aaaaaaa", true},
		{"boop-a-orph-bbbbbbb", false},
	} {
		if _, err := st.UpsertRun(ctx, Run{
			ID: tc.id, Owner: "acme", Repo: "b", PRNumber: 1,
			CommitSHA: "aaaaaaa", Status: StatusRunning, StartedAt: old, TenantID: "acme",
		}); err != nil {
			t.Fatalf("seed %s: %v", tc.id, err)
		}
		if tc.request {
			if _, err := st.RequestRunCancel(ctx, tc.id, "github:9090"); err != nil {
				t.Fatalf("request cancel %s: %v", tc.id, err)
			}
		}
	}
	// The cancel transition runs first.
	if _, err := st.MarkCanceledRuns(ctx); err != nil {
		t.Fatalf("mark canceled: %v", err)
	}
	// The orphan pass must not touch the canceled row.
	n, err := st.MarkOrphanedRuns(ctx, time.Hour)
	if err != nil {
		t.Fatalf("mark orphaned: %v", err)
	}
	if n != 1 {
		t.Errorf("orphaned rows = %d, want 1 (the cancel-requested row is skipped)", n)
	}
	canceled, err := st.GetRun(ctx, "boop-a-canc-aaaaaaa")
	if err != nil {
		t.Fatalf("get canceled: %v", err)
	}
	if canceled.Status != StatusCanceled || canceled.FailureClass != "" {
		t.Errorf("canceled row drifted: status=%q failure_class=%q", canceled.Status, canceled.FailureClass)
	}
	orph, err := st.GetRun(ctx, "boop-a-orph-bbbbbbb")
	if err != nil {
		t.Fatalf("get orphan: %v", err)
	}
	if orph.Status != StatusFailed {
		t.Errorf("orphan status = %q, want failed", orph.Status)
	}
}

func TestCountTenantReviewsToday_ExcludesCanceled(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "Acme", Plan: PlanPowerSolo, StorageQuotaGB: 10, DailyReviewLimit: 5}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC()
	midnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	for i, status := range []RunStatus{StatusSucceeded, StatusFailed, StatusRunning, StatusCanceled} {
		id := "boop-acme-cap-" + string(status) + "-aaaaaaa"
		if _, err := st.UpsertRun(ctx, Run{
			ID: id, Owner: "acme", Repo: "b", PRNumber: i + 1,
			CommitSHA: "aaaaaaa", Status: status, StartedAt: now, TenantID: "acme",
		}); err != nil {
			t.Fatalf("seed %s: %v", id, err)
		}
	}
	count, err := st.CountTenantReviewsToday(ctx, "acme", midnight)
	if err != nil {
		t.Fatalf("count: %v", err)
	}
	if count != 3 {
		t.Errorf("cap count = %d, want 3 (the canceled run is exempt)", count)
	}
}
