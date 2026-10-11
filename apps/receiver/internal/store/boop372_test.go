package store

// BOOP-372: the runs→prs link. The exit criteria: a
// webhook-shaped UpsertRun with no prior prs row creates one and
// both commit together; a direct INSERT INTO runs for a missing
// PR fails with the FK violation; a NULL-tenant run (the legacy
// shape) stays exempt via MATCH SIMPLE; EnsurePR is idempotent
// and never overwrites the webhook-owned facts; and a rerun of a
// grandfathered run still works because CreateRerun ensures the
// PR row in its own transaction.

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestBOOP372_UpsertRunEnsuresPR(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	// Webhook shape: tenant resolved, no prs row anywhere.
	now := time.Now().UTC()
	run, err := s.UpsertRun(ctx, Run{
		ID: "boop-acme-boop-7-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "aaaaaaa", Status: StatusRunning,
		StartedAt: now, TenantID: "acme",
	})
	if err != nil {
		t.Fatalf("upsert run: %v", err)
	}
	if run.ID != "boop-acme-boop-7-aaaaaaa" {
		t.Errorf("run id = %q", run.ID)
	}
	pr, err := s.GetPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("auto-ensured pr read: %v", err)
	}
	if pr.State != PRStateOpen || pr.Title != "" {
		t.Errorf("minimal pr row wrong shape: %+v", pr)
	}

	// Both sides of the write are visible after one call: the
	// ensure and the insert committed together.
	if _, err := s.GetRun(ctx, run.ID); err != nil {
		t.Fatalf("run read after ensure: %v", err)
	}

	// A second UpsertRun (re-delivery) is still a no-op on the
	// PR row and does not duplicate it.
	if _, err := s.UpsertRun(ctx, Run{
		ID: "boop-acme-boop-7-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "aaaaaaa", Status: StatusSucceeded,
		StartedAt: now, TenantID: "acme",
	}); err != nil {
		t.Fatalf("second upsert: %v", err)
	}
	prs, _, err := s.ListPRs(ctx, "acme", PRFilter{}, "", 200)
	if err != nil {
		t.Fatalf("list prs: %v", err)
	}
	if len(prs) != 1 {
		t.Errorf("prs rows = %d, want 1 (ensure did not duplicate)", len(prs))
	}
}

func TestBOOP372_DirectInsertFKViolation(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO runs (id, owner, repo, pr_number, commit_sha, status, started_at, created_at, updated_at, tenant_id)
		VALUES ('run-orphan', 'acme', 'boop', 42, 'abc1234', 'running', $1, $1, $1, 'acme')
	`, now)
	if err == nil {
		t.Fatal("direct run insert without a prs row was accepted; the FK is not enforced")
	}
	if !strings.Contains(err.Error(), "runs_pr_fkey") && !strings.Contains(err.Error(), "foreign key") {
		t.Errorf("unexpected error shape: %v", err)
	}
}

func TestBOOP372_NullTenantExempt(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	// The legacy single-tenant shape: no tenant on the run, no
	// prs row possible. MATCH SIMPLE satisfies the composite FK
	// on the NULL key column — the grandfathering the NOT VALID
	// constraint intends, and the gap RepairMissingPRs exists
	// for (it skips these rows; there is nothing to repair onto).
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO runs (id, owner, repo, pr_number, commit_sha, status, started_at, created_at, updated_at, tenant_id)
		VALUES ('run-legacy-null', 'acme', 'boop', 9, 'abc1234', 'running', $1, $1, $1, NULL)
	`, now); err != nil {
		t.Fatalf("null-tenant run insert should be FK-exempt: %v", err)
	}
}

func TestBOOP372_EnsurePRIdempotentPreservesFacts(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	// The webhook created the PR first, with facts.
	if _, err := s.UpsertPR(ctx, PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Title: "a real title", HeadSHA: "deadbee", State: PRStateOpen,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	before, err := s.GetPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("pr read: %v", err)
	}

	// The ensure must not overwrite the webhook-owned columns.
	if err := s.EnsurePR(ctx, "acme", "acme", "boop", 7); err != nil {
		t.Fatalf("ensure on existing pr: %v", err)
	}
	after, err := s.GetPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("pr read after ensure: %v", err)
	}
	if after.Title != before.Title || after.HeadSHA != before.HeadSHA || after.State != before.State {
		t.Errorf("ensure overwrote webhook facts: before %+v after %+v", before, after)
	}
	if !after.LastSeenAt.Equal(before.LastSeenAt) {
		t.Errorf("ensure bumped last_seen_at: %v -> %v", before.LastSeenAt, after.LastSeenAt)
	}
}

func TestBOOP372_EnsureIsTransactional(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	// The ensure participates in the caller's transaction: a
	// caller that fails after ensuring leaves no PR row behind.
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	if err := ensurePR(ctx, tx, "acme", "acme", "boop", 8); err != nil {
		t.Fatalf("ensure in tx: %v", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if _, err := s.GetPR(ctx, "acme", "acme", "boop", 8); !errIsUnknownPR(err) {
		t.Errorf("rolled-back ensure left a prs row: err = %v", err)
	}
}

func TestBOOP372_CreateRerunEnsuresPR(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedPRWithRun(t, s, "acme", "acme", "boop", 7, "")

	// The prior run is grandfathered: tenant-attributed, no prs
	// row — the shape an operator's Requeue click hits on a
	// pre-FK database. CreateRerun must create the PR row in
	// its own transaction or the insert dies on the FK.
	seedGrandfatheredRun(t, s, "run-prior", "acme", "acme", "boop", 55)

	next := Run{
		ID: "boop-acme-boop-55-aaaaaaa-r1", Owner: "acme", Repo: "boop", PRNumber: 55,
		CommitSHA: "aaaaaaa", ReviewNumber: 2,
		Reason:      "rerun: manual",
		Status:      StatusPending,
		StartedAt:   time.Now().UTC(),
		TenantID:    "acme",
		ParentRunID: "run-prior",
	}
	if _, err := s.CreateRerun(ctx, next, "run-prior"); err != nil {
		t.Fatalf("create rerun over a missing prs row: %v", err)
	}
	if _, err := s.GetPR(ctx, "acme", "acme", "boop", 55); err != nil {
		t.Fatalf("rerun did not ensure the prs row: %v", err)
	}
}
