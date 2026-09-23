package store

import (
	"context"
	"testing"
	"time"
)

func TestScratchKpiToday(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "t1", DisplayName: "t1", Plan: PlanSolo, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	midnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	t.Logf("now=%s midnight=%s", now, midnight)
	if _, err := s.UpsertRun(ctx, Run{ID: "r1", Owner: "a", Repo: "b", PRNumber: 1, CommitSHA: "x", ReviewNumber: 1, InstallationID: 1, Status: StatusSucceeded, StartedAt: now.Add(-time.Minute), TenantID: "t1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpsertRun(ctx, Run{ID: "r2", Owner: "a", Repo: "b", PRNumber: 2, CommitSHA: "y", ReviewNumber: 1, InstallationID: 1, Status: StatusFailed, StartedAt: clampish(midnight), TenantID: "t1"}); err != nil {
		t.Fatal(err)
	}
	var n int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM runs WHERE started_at >= $1`, midnight.UTC().Format(time.RFC3339Nano)).Scan(&n); err != nil {
		t.Fatal(err)
	}
	t.Logf("count today = %d", n)
	var rows int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM runs`).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	t.Logf("rows total = %d", rows)
}

func clampish(t time.Time) time.Time { return t.Add(time.Minute) }
