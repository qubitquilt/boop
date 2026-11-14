package store

import (
	"context"
	"strings"
	"testing"
	"time"
)

// #1007: the blob-retention ledger is independent of run history, drives
// the sweep, and leaves a tombstone after the object is deleted.
func TestBOOP1007_BlobRetentionLedger(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	upsertSeedTenant(t, s, "acme")
	upsertSeedTenant(t, s, "beta")

	now := time.Now().UTC().Truncate(time.Second)
	const runID = "boop-acme-repo-1-abc1234"
	if _, err := s.UpsertRun(ctx, Run{
		ID: runID, Owner: "acme", Repo: "repo", PRNumber: 1,
		CommitSHA: "abc1234", TenantID: "acme", Status: StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	retainUntil := now.AddDate(0, 0, 90)
	const key = "acme/acme-repo/boop-acme-repo-1-abc1234/diff/diff.txt"
	if err := s.RecordArtifactForStage(ctx, Artifact{
		RunID: runID, Kind: "diff", S3Key: key,
		SizeBytes: 12, SHA256: "abc", Uploaded: true,
		TenantID: "acme", RetainUntil: retainUntil,
	}); err != nil {
		t.Fatalf("record artifact: %v", err)
	}

	// Inside the lock window: not due.
	due, err := s.ListDueBlobDeletions(ctx, now, 10)
	if err != nil {
		t.Fatalf("list due inside window: %v", err)
	}
	if len(due) != 0 {
		t.Fatalf("due inside window = %d, want 0", len(due))
	}

	// A second tenant's blob, due at the same time, must not appear in
	// the tenant-scoped read for acme.
	if _, err := s.UpsertRun(ctx, Run{
		ID: "beta-run", Owner: "beta", Repo: "repo", PRNumber: 2,
		CommitSHA: "def5678", TenantID: "beta", Status: StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed beta run: %v", err)
	}
	otherKey := "beta/beta-repo/boop-beta-repo-2-def5678/logs/run.jsonl"
	if err := s.RecordArtifact(ctx, Artifact{
		RunID: "beta-run", Kind: "logs", S3Key: otherKey,
		TenantID: "beta", RetainUntil: retainUntil.AddDate(0, 0, 10),
	}); err != nil {
		t.Fatalf("record beta artifact: %v", err)
	}

	// The run row is pruned, but the ledger row must survive: the
	// object can still be inside its window (or a tenant extended it).
	if _, err := s.db.ExecContext(ctx, `DELETE FROM runs WHERE id = $1`, runID); err != nil {
		t.Fatalf("delete run: %v", err)
	}
	due, err = s.ListDueBlobDeletions(ctx, retainUntil.Add(time.Minute), 10)
	if err != nil {
		t.Fatalf("list due after window: %v", err)
	}
	if len(due) != 1 || due[0].S3Key != key {
		t.Fatalf("due after window = %+v, want only %s", due, key)
	}
	if due[0].TenantID != "acme" || due[0].State != BlobStateLive || due[0].SHA256 != "abc" {
		t.Fatalf("due row = %+v", due[0])
	}

	scoped, err := s.ListDueTenantBlobDeletions(ctx, "beta", retainUntil.AddDate(0, 0, 11), 10)
	if err != nil {
		t.Fatalf("list due for beta: %v", err)
	}
	if len(scoped) != 1 || scoped[0].S3Key != otherKey {
		t.Fatalf("beta due = %+v", scoped)
	}

	// Deleting the object turns the row into a tombstone; it is no
	// longer due and the live count drops.
	if err := s.MarkBlobTombstoned(ctx, key, now); err != nil {
		t.Fatalf("tombstone: %v", err)
	}
	due, err = s.ListDueBlobDeletions(ctx, retainUntil.Add(time.Hour), 10)
	if err != nil {
		t.Fatalf("list due after tombstone: %v", err)
	}
	if len(due) != 0 {
		t.Fatalf("tombstoned blob still due: %+v", due)
	}
	live, err := s.CountLockedTenantBlobs(ctx, "acme", now)
	if err != nil {
		t.Fatalf("count live: %v", err)
	}
	if live != 0 {
		t.Fatalf("live acme blobs = %d, want 0", live)
	}

	// A re-index of the same key revives the row: the object exists
	// again, so it must be sweepable again. Recreate the run first —
	// this is the reality of a run whose history was pruned and then
	// re-appeared, and the artifact FK still requires it.
	if _, err := s.UpsertRun(ctx, Run{
		ID: runID, Owner: "acme", Repo: "repo", PRNumber: 1,
		CommitSHA: "abc1234", TenantID: "acme", Status: StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("re-seed run: %v", err)
	}
	if err := s.RecordArtifact(ctx, Artifact{
		RunID: runID, Kind: "diff", S3Key: key,
		SizeBytes: 20, SHA256: "def", Uploaded: true,
		TenantID: "acme", RetainUntil: retainUntil.AddDate(0, 0, 1),
	}); err != nil {
		t.Fatalf("re-index: %v", err)
	}
	var state string
	var deletedAt *time.Time
	if err := s.db.QueryRowContext(ctx, `SELECT state, deleted_at FROM blob_retention WHERE s3_key = $1`, key).Scan(&state, &deletedAt); err != nil {
		t.Fatalf("read revived row: %v", err)
	}
	if state != BlobStateLive || deletedAt != nil {
		t.Fatalf("revived row = state %q deleted_at %v", state, deletedAt)
	}

	// Tombstones expire on the run-retention window.
	if err := s.MarkBlobTombstoned(ctx, key, now.Add(-2*time.Hour)); err != nil {
		t.Fatalf("re-tombstone: %v", err)
	}
	pruned, err := s.PruneBlobTombstones(ctx, time.Hour)
	if err != nil {
		t.Fatalf("prune tombstones: %v", err)
	}
	if pruned != 1 {
		t.Fatalf("pruned tombstones = %d, want 1", pruned)
	}
	var remaining int
	if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM blob_retention WHERE s3_key = $1`, key).Scan(&remaining); err != nil {
		t.Fatalf("count remaining: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("tombstone survived its pruning window")
	}
}

// A failed delete moves the row behind unattempted ones, so a batch of
// permanently failing rows cannot starve later due blobs.
func TestBOOP1007_FailedAttemptDoesNotStarveTheQueue(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	upsertSeedTenant(t, s, "acme")
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := s.UpsertRun(ctx, Run{
		ID: "run-1", Owner: "acme", Repo: "repo", PRNumber: 1,
		CommitSHA: "abc1234", TenantID: "acme", Status: StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	old := now.AddDate(0, 0, -10)
	recent := now.AddDate(0, 0, -1)
	for _, key := range []string{
		"acme/acme-repo/run-1/diff/old.txt",
		"acme/acme-repo/run-1/diff/recent.txt",
	} {
		retain := old
		if key == "acme/acme-repo/run-1/diff/recent.txt" {
			retain = recent
		}
		if err := s.RecordArtifact(ctx, Artifact{
			RunID: "run-1", Kind: "diff", S3Key: key,
			TenantID: "acme", RetainUntil: retain, Uploaded: true,
		}); err != nil {
			t.Fatalf("record %s: %v", key, err)
		}
	}

	if err := s.MarkBlobDeleteAttemptFailed(ctx, "acme/acme-repo/run-1/diff/old.txt", now); err != nil {
		t.Fatalf("mark failed attempt: %v", err)
	}

	one, err := s.ListDueBlobDeletions(ctx, now, 1)
	if err != nil {
		t.Fatalf("list due: %v", err)
	}
	if len(one) != 1 {
		t.Fatalf("due = %d, want 1", len(one))
	}
	if one[0].S3Key != "acme/acme-repo/run-1/diff/recent.txt" {
		t.Fatalf("first due = %s, want the unattempted row", one[0].S3Key)
	}
	if one[0].DeleteAttempts != 0 || one[0].LastAttemptAt != nil {
		t.Fatalf("fresh row carries attempt state: %+v", one[0])
	}

	two, err := s.ListDueBlobDeletions(ctx, now, 2)
	if err != nil {
		t.Fatalf("list both: %v", err)
	}
	if len(two) != 2 || two[1].S3Key != "acme/acme-repo/run-1/diff/old.txt" {
		t.Fatalf("ordering = %+v, want the failed row last", two)
	}
	if two[1].DeleteAttempts != 1 || two[1].LastAttemptAt == nil {
		t.Fatalf("failed row attempt state = %+v", two[1])
	}
}

// Offboarding reports only blobs the lock still holds. An expired row
// the sweep has not processed yet is due, not locked.
func TestBOOP1007_CountLockedTenantBlobsExcludesExpired(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	upsertSeedTenant(t, s, "acme")
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := s.UpsertRun(ctx, Run{
		ID: "run-1", Owner: "acme", Repo: "repo", PRNumber: 1,
		CommitSHA: "abc1234", TenantID: "acme", Status: StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	for _, tc := range []struct {
		key    string
		retain time.Time
	}{
		{"acme/acme-repo/run-1/diff/expired.txt", now.Add(-time.Hour)},
		{"acme/acme-repo/run-1/diff/locked.txt", now.AddDate(0, 0, 10)},
	} {
		if err := s.RecordArtifact(ctx, Artifact{
			RunID: "run-1", Kind: "diff", S3Key: tc.key,
			TenantID: "acme", RetainUntil: tc.retain, Uploaded: true,
		}); err != nil {
			t.Fatalf("record %s: %v", tc.key, err)
		}
	}
	locked, err := s.CountLockedTenantBlobs(ctx, "acme", now)
	if err != nil {
		t.Fatalf("count locked: %v", err)
	}
	if locked != 1 {
		t.Fatalf("locked = %d, want 1 (the expired row is not locked)", locked)
	}
}

// A database that already applied the original v59 shape must receive
// the retry columns and the new due index from v60. Re-running v60 is a
// no-op, which matters if a partial upgrade retries.
func TestBOOP1007_MigrateV60UpgradesAnAppliedV59(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	// Simulate the original v59 table: no retry columns, and the old
	// retain_until-only due index.
	if _, err := s.db.ExecContext(ctx, `ALTER TABLE blob_retention DROP COLUMN IF EXISTS delete_attempts`); err != nil {
		t.Fatalf("drop delete_attempts: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `ALTER TABLE blob_retention DROP COLUMN IF EXISTS last_attempt_at`); err != nil {
		t.Fatalf("drop last_attempt_at: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `DROP INDEX IF EXISTS idx_blob_retention_due`); err != nil {
		t.Fatalf("drop due index: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `CREATE INDEX idx_blob_retention_due ON blob_retention(retain_until) WHERE state = 'live'`); err != nil {
		t.Fatalf("create old due index: %v", err)
	}

	for attempt := 1; attempt <= 2; attempt++ {
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("begin v60 attempt %d: %v", attempt, err)
		}
		if err := migrateV60(ctx, tx); err != nil {
			_ = tx.Rollback()
			t.Fatalf("migrate v60 attempt %d: %v", attempt, err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatalf("commit v60 attempt %d: %v", attempt, err)
		}
	}

	for _, col := range []string{"delete_attempts", "last_attempt_at"} {
		has, err := hasColumn(ctx, s.db, "blob_retention", col)
		if err != nil {
			t.Fatalf("hasColumn %s: %v", col, err)
		}
		if !has {
			t.Fatalf("%s missing after v60", col)
		}
	}
	var indexDef string
	if err := s.db.QueryRowContext(ctx, `SELECT pg_get_indexdef('idx_blob_retention_due'::regclass)`).Scan(&indexDef); err != nil {
		t.Fatalf("read index definition: %v", err)
	}
	if !strings.Contains(indexDef, "last_attempt_at") || !strings.Contains(indexDef, "retain_until") {
		t.Fatalf("due index = %q, want the retry ordering", indexDef)
	}
}

// A caller that records an artifact without a resolved retain-until (a
// seed or a backfill) writes the artifact row and no ledger row.
func TestBOOP1007_NoRetainUntilWritesNoLedgerRow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	if _, err := s.UpsertRun(ctx, Run{
		ID: "legacy-run", Owner: "legacy", Repo: "repo", PRNumber: 1,
		CommitSHA: "abc1234", Status: StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if err := s.RecordArtifact(ctx, Artifact{
		RunID: "legacy-run", Kind: "diff", S3Key: "legacy/diff.txt", Uploaded: true,
	}); err != nil {
		t.Fatalf("record: %v", err)
	}
	var n int
	if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM blob_retention`).Scan(&n); err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 0 {
		t.Fatalf("ledger rows = %d, want 0", n)
	}
}
