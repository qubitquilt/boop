package store

// #1717: stale `pending` runs must not consume tenant budget
// forever. The retention tick terminalizes pending rows
// untouched longer than the stale TTL (age from updated_at);
// fresh rows, re-activated rows, queued/parked rows (owned by
// the workflow queue and the pending-review park), running
// rows (owned by the Job), terminal rows, and cancel-requested
// rows (owned by the reconciler, BOOP-143) are untouched.

import (
	"context"
	"strings"
	"testing"
	"time"
)

// seedRunRowDirect inserts a run row with controlled
// created_at/updated_at, bypassing UpsertRun's timestamp
// normalization so the stale/fresh boundary — measured from
// updated_at (#1719 review) — is exact.
func seedRunRowDirect(t *testing.T, s *Store, id string, status RunStatus, createdAt, updatedAt time.Time, tenantID string, cancelRequested bool) {
	t.Helper()
	var cancelAt interface{}
	if cancelRequested {
		cancelAt = time.Now().UTC()
	}
	if _, err := s.db.ExecContext(context.Background(), `
		INSERT INTO runs (
			id, owner, repo, pr_number, commit_sha, base_ref,
			review_number, reason, installation_id, status,
			tenant_id, facet, attempt, anchor_type, anchor_ref,
			created_at, started_at, updated_at, cancel_requested_at
		) VALUES ($1, 'qubitquilt', 'boop', 1, 'aaaaaaa', 'main',
			1, 'pull_request.synchronize', 1, $2,
			NULLIF($3, ''), 'review', 0, 'pr', '1',
			$4, $4, $5, $6)
	`, id, string(status), tenantID, createdAt, updatedAt, cancelAt); err != nil {
		t.Fatalf("seed run %s: %v", id, err)
	}
}

func TestBOOP1717_ReapStalePendingRunsTerminalizesOnlyStale(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	stale := now.Add(-72 * time.Hour)
	fresh := now.Add(-time.Hour)

	seedRunRowDirect(t, s, "stale-pending", StatusPending, stale, stale, "", false)
	// Created long ago but re-activated just now (updated_at
	// fresh): created_at is the first attempt's timestamp and
	// must not make this row look stale (#1719 review).
	seedRunRowDirect(t, s, "reactivated-pending", StatusPending, stale, fresh, "", false)
	seedRunRowDirect(t, s, "stale-parked", StatusParked, stale, stale, "", false)
	seedRunRowDirect(t, s, "stale-queued", StatusQueued, stale, stale, "", false)
	seedRunRowDirect(t, s, "fresh-pending", StatusPending, fresh, fresh, "", false)
	seedRunRowDirect(t, s, "old-running", StatusRunning, stale, stale, "", false)
	seedRunRowDirect(t, s, "old-succeeded", StatusSucceeded, stale, stale, "", false)
	seedRunRowDirect(t, s, "stale-cancel-requested", StatusPending, stale, stale, "", true)

	n, err := s.ReapStalePendingRuns(ctx, 48*time.Hour)
	if err != nil {
		t.Fatalf("reap: %v", err)
	}
	if n != 1 {
		t.Fatalf("reaped = %d, want 1 (only the untouched stale pending row)", n)
	}

	for _, id := range []string{"stale-pending"} {
		got, err := s.GetRun(ctx, id)
		if err != nil {
			t.Fatalf("get %s: %v", id, err)
		}
		if got.Status != StatusFailed {
			t.Errorf("%s status = %q, want %q", id, got.Status, StatusFailed)
		}
		if !strings.Contains(got.Error, "stale pending run reaped") {
			t.Errorf("%s error = %q, want the stale reap reason", id, got.Error)
		}
		if got.EndedAt == nil {
			t.Errorf("%s ended_at is nil after reap", id)
		}
	}

	untouched := map[string]RunStatus{
		"reactivated-pending":    StatusPending,
		"stale-parked":           StatusParked,
		"stale-queued":           StatusQueued,
		"fresh-pending":          StatusPending,
		"old-running":            StatusRunning,
		"old-succeeded":          StatusSucceeded,
		"stale-cancel-requested": StatusPending,
	}
	for id, want := range untouched {
		got, err := s.GetRun(ctx, id)
		if err != nil {
			t.Fatalf("get %s: %v", id, err)
		}
		if got.Status != want {
			t.Errorf("%s status = %q, want untouched %q", id, got.Status, want)
		}
		if strings.Contains(got.Error, "stale pending run reaped") {
			t.Errorf("%s error = %q, must not carry the reap reason", id, got.Error)
		}
	}

	// Idempotent: a second pass finds nothing left to reap.
	n, err = s.ReapStalePendingRuns(ctx, 48*time.Hour)
	if err != nil {
		t.Fatalf("second reap: %v", err)
	}
	if n != 0 {
		t.Errorf("second reap = %d, want 0", n)
	}
}

func TestBOOP1717_BudgetAdmitsAfterReap(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (id, display_name, plan, max_concurrent_reviews, created_at, updated_at)
		VALUES ('acme', 'acme', 'free', 1, now(), now())
	`); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	// The stale pending row is the tenant's only budget slot.
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO prs (tenant_id, owner, repo, pr_number, state, last_seen_at)
		VALUES ('acme', 'qubitquilt', 'boop', 1, 'open', now())
	`); err != nil {
		t.Fatalf("seed pr row: %v", err)
	}
	staleAt := time.Now().UTC().Add(-72 * time.Hour)
	seedRunRowDirect(t, s, "stale-holder", StatusPending, staleAt, staleAt, "acme", false)

	admitted, reason, err := s.ReserveRunWithinBudgetWithReason(ctx, budgetTestRun("new-run", "acme", 2))
	if err != nil {
		t.Fatalf("reserve before reap: %v", err)
	}
	if admitted || reason != ReserveDenyBudget {
		t.Fatalf("reserve before reap = (%v, %q), want denied (budget)", admitted, reason)
	}

	n, err := s.ReapStalePendingRuns(ctx, 48*time.Hour)
	if err != nil {
		t.Fatalf("reap: %v", err)
	}
	if n != 1 {
		t.Fatalf("reaped = %d, want 1", n)
	}

	admitted, reason, err = s.ReserveRunWithinBudgetWithReason(ctx, budgetTestRun("new-run", "acme", 2))
	if err != nil {
		t.Fatalf("reserve after reap: %v", err)
	}
	if !admitted {
		t.Errorf("reserve after reap denied (%q), want admitted once the stale row is reaped", reason)
	}
}

func TestBOOP1717_RunRetentionReapsStalePending(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	staleAt := time.Now().UTC().Add(-72 * time.Hour)
	seedRunRowDirect(t, s, "stale-pending", StatusPending, staleAt, staleAt, "", false)

	res, err := s.RunRetention(ctx, DefaultRetention, 0)
	if err != nil {
		t.Fatalf("run retention: %v", err)
	}
	if res.StalePending != 1 {
		t.Errorf("StalePending = %d, want 1", res.StalePending)
	}
	got, err := s.GetRun(ctx, "stale-pending")
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.Status != StatusFailed {
		t.Errorf("run status = %q, want %q after the retention reap", got.Status, StatusFailed)
	}
}
