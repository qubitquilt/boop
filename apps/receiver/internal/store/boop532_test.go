package store

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

// BOOP-532: the frozen-input digests are indexed, so a run can be
// found by its inputs.
//
// The indexes exist for one query: given a digest, the runs that used
// it. The test proves three things and none of them is "the index
// exists in the catalog":
//
//  1. The query answers. It returns the runs that recorded the digest,
//     from the manifest row and from the attempt row, and it does not
//     return the runs that did not.
//  2. The planner serves the query from the index. The plan is read
//     with `enable_seqscan` off, so a missing index fails the query
//     outright instead of quietly falling back to a table scan.
//  3. The write path is unaffected. The manifest write is measured,
//     and the plan for it still resolves its conflict on the primary
//     key.
//
// The digests here are the real shape: 64 lowercase hex characters.

// explainPlan returns the planner's plan for a statement, with the
// sequential scan disabled. With seqscan off, Postgres must use an
// index or fail with "could not find an alternative plan", so a plan
// that names the index proves the index serves this statement.
func explainPlan(t *testing.T, s *Store, statement string, args ...any) string {
	t.Helper()
	ctx := context.Background()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a read-only transaction
	if _, err := tx.ExecContext(ctx, `SET LOCAL enable_seqscan = off`); err != nil {
		t.Fatalf("disable seqscan: %v", err)
	}
	rows, err := tx.QueryContext(ctx, "EXPLAIN (FORMAT TEXT) "+statement, args...)
	if err != nil {
		t.Fatalf("explain %q: %v", statement, err)
	}
	defer rows.Close()
	var lines []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatalf("scan plan: %v", err)
		}
		lines = append(lines, line)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("plan rows: %v", err)
	}
	return strings.Join(lines, "\n")
}

func TestBOOP532_FrozenInputDigestsAreIndexed(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	digest := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	other := "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"

	manifestTestRun(t, s, "digest-run-a")
	manifestTestRun(t, s, "digest-run-b")
	manifestTestRun(t, s, "digest-run-c")
	manifestTestRun(t, s, "digest-run-config")

	for _, m := range []RunManifest{
		{RunID: "digest-run-a", Kind: "input", Digest: digest, BlobVerified: true},
		{RunID: "digest-run-b", Kind: "input", Digest: digest, BlobVerified: true},
		{RunID: "digest-run-c", Kind: "input", Digest: other, BlobVerified: true},
		// The same digest, recorded as the run's configuration
		// manifest. A configuration digest is not a frozen input, so
		// this run must not answer an input lookup.
		{RunID: "digest-run-config", Kind: "configuration", Digest: digest, BlobVerified: true},
	} {
		if err := s.RecordRunManifest(ctx, m); err != nil {
			t.Fatalf("record manifest %s: %v", m.RunID, err)
		}
	}

	// An attempt bound to the same digest finds the run as well: the
	// frozen input is recorded in two places, and the lookup covers
	// both.
	if _, _, err := s.AcquireRunAttempt(ctx, "digest-run-a", AttemptDigests{
		InputDigest:         digest,
		ConfigurationDigest: other,
		CodeDigest:          "sha256:code",
	}); err != nil {
		t.Fatalf("acquire attempt: %v", err)
	}

	// A configuration manifest carries the same digest as the input
	// manifest of another run. The input lookup must not answer with
	// that run: the digest it holds is a configuration digest, not a
	// frozen input.
	runs, err := s.ListRunsByInputDigest(ctx, digest)
	if err != nil {
		t.Fatalf("list runs by digest: %v", err)
	}
	if len(runs) != 2 || runs[0] != "digest-run-a" || runs[1] != "digest-run-b" {
		t.Fatalf("runs by digest = %v, want [digest-run-a digest-run-b]", runs)
	}

	otherRuns, err := s.ListRunsByInputDigest(ctx, other)
	if err != nil {
		t.Fatalf("list runs by other digest: %v", err)
	}
	if len(otherRuns) != 1 || otherRuns[0] != "digest-run-c" {
		t.Fatalf("runs by other digest = %v, want [digest-run-c]", otherRuns)
	}

	// The attempts are listed newest first within each run. The run
	// executes the same inputs twice, so the listing has to put the
	// second attempt in front of the first.
	if err := s.FinishLatestRunAttempt(ctx, "digest-run-a", RunAttemptPassed); err != nil {
		t.Fatalf("finish the first attempt: %v", err)
	}
	if _, _, err := s.AcquireRunAttempt(ctx, "digest-run-a", AttemptDigests{
		InputDigest:         digest,
		ConfigurationDigest: other,
		CodeDigest:          "sha256:code",
	}); err != nil {
		t.Fatalf("acquire the second attempt: %v", err)
	}

	attempts, err := s.ListAttemptsByInputDigest(ctx, digest)
	if err != nil {
		t.Fatalf("list attempts by digest: %v", err)
	}
	if len(attempts) != 2 {
		t.Fatalf("attempts by digest = %+v, want 2 attempts", attempts)
	}
	if attempts[0].RunID != "digest-run-a" || attempts[0].Attempt != 2 {
		t.Fatalf("the first attempt listed = %s attempt %d, want digest-run-a attempt 2", attempts[0].RunID, attempts[0].Attempt)
	}
	if attempts[1].RunID != "digest-run-a" || attempts[1].Attempt != 1 {
		t.Fatalf("the second attempt listed = %s attempt %d, want digest-run-a attempt 1", attempts[1].RunID, attempts[1].Attempt)
	}

	// A digest that is not a digest is refused. An empty address is
	// not an address, and answering it with every run would be a lie.
	if _, err := s.ListRunsByInputDigest(ctx, "not-a-digest"); err == nil {
		t.Fatal("a malformed digest was accepted")
	}
	if _, err := s.ListAttemptsByInputDigest(ctx, ""); err == nil {
		t.Fatal("an empty digest was accepted")
	}

	// The planner serves both lookups from the new indexes. With the
	// sequential scan disabled, a missing index is an error rather
	// than a slow plan.
	manifestPlan := explainPlan(t, s,
		`SELECT run_id FROM run_input_manifests WHERE digest = $1 AND kind = 'input'`, digest)
	if !strings.Contains(manifestPlan, "idx_run_input_manifests_digest") {
		t.Fatalf("the manifest lookup does not use its index:\n%s", manifestPlan)
	}
	attemptPlan := explainPlan(t, s,
		`SELECT run_id FROM run_attempts WHERE input_digest = $1`, digest)
	if !strings.Contains(attemptPlan, "idx_run_attempts_input_digest") {
		t.Fatalf("the attempt lookup does not use its index:\n%s", attemptPlan)
	}

	// The write path is unaffected. The upsert still resolves its
	// conflict on the primary key, and the measured cost of a write
	// stays under the ceiling this test states.
	writePlan := explainPlan(t, s, `
		INSERT INTO run_input_manifests (
			run_id, kind, digest, s3_key, size_bytes, input_count,
			blob_verified, blob_missing, verified_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		ON CONFLICT (run_id, kind) DO UPDATE SET
			digest        = excluded.digest,
			s3_key        = excluded.s3_key,
			size_bytes    = excluded.size_bytes,
			input_count   = excluded.input_count,
			blob_verified = excluded.blob_verified,
			blob_missing  = excluded.blob_missing,
			verified_at   = excluded.verified_at`,
		"digest-run-a", "input", digest, "key", 128, 4, true, false, nil)
	if !strings.Contains(writePlan, "run_input_manifests_pkey") {
		t.Fatalf("the manifest write no longer resolves on the primary key:\n%s", writePlan)
	}

	const writes = 50
	start := time.Now()
	for i := 0; i < writes; i++ {
		if err := s.RecordRunManifest(ctx, RunManifest{
			RunID: "digest-run-a", Kind: "input", Digest: digest,
			S3Key: fmt.Sprintf("key-%d", i), SizeBytes: 128, InputCount: 4,
			BlobVerified: true,
		}); err != nil {
			t.Fatalf("write %d: %v", i, err)
		}
	}
	elapsed := time.Since(start)
	t.Logf("BOOP-532: %d manifest writes in %s (%.2fms per write)", writes, elapsed, elapsed.Seconds()*1000/writes)
	if elapsed > 5*time.Second {
		t.Fatalf("the manifest write path got slower: %d writes took %s", writes, elapsed)
	}
}
