package store

// #1006: attempt lineage, snapshots and A/B reports.
//
// The bar:
//   - a new attempt after a terminal one names the source attempt and
//     records the provider/model it ran with;
//   - the source attempt's findings survive the next attempt's
//     replacement of the per-run findings table;
//   - the runner's report round-trips through the comparison store;
//   - a finished target attempt snapshots its own findings.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
)

func TestBOOP1006_NewAttemptLinksItsSourceAndSnapshotsFindings(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)

	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests("", testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("attempt 1: %v", err)
	}
	if _, _, err := s.AcquireRunAttempt(ctx, runID, AttemptDigests{
		InputDigest: testInputDigest, ConfigurationDigest: testConfigDigest,
		CodeDigest: "abc1234", Model: "vendor/old", Provider: "openrouter",
	}); err != nil {
		t.Fatalf("bind attempt 1 input: %v", err)
	}
	if err := s.ReplaceFindings(ctx, runID, []Finding{{
		ID: "B-1", RunID: runID, Lens: "correctness", Severity: "blocking",
		Headline: "null dereference", Rationale: "missing guard", Posted: true,
	}}); err != nil {
		t.Fatalf("findings: %v", err)
	}
	if err := s.FinishLatestRunAttempt(ctx, runID, RunAttemptPassed); err != nil {
		t.Fatalf("finish attempt 1: %v", err)
	}

	// A new configuration on the same input starts attempt 2 and links it.
	row, resumed, err := s.AcquireRunAttempt(ctx, runID, AttemptDigests{
		InputDigest: testInputDigest, ConfigurationDigest: "4444444444444444444444444444444444444444444444444444444444444444",
		CodeDigest: "abc1234", Model: "vendor/new", Provider: "opencode",
	})
	if err != nil {
		t.Fatalf("attempt 2: %v", err)
	}
	if resumed {
		t.Error("a terminal attempt must be followed by a new one, not resumed")
	}
	if row.Attempt != 2 || row.SourceRunID != runID || row.SourceAttempt != 1 {
		t.Errorf("attempt 2 = %+v, want source %s/1", row, runID)
	}
	if row.Model != "vendor/new" || row.Provider != "opencode" {
		t.Errorf("provider/model = %q/%q, want vendor/new/opencode", row.Model, row.Provider)
	}

	source, err := s.ListAttemptFindings(ctx, runID, 1)
	if err != nil {
		t.Fatalf("source snapshot: %v", err)
	}
	if len(source) != 1 || source[0].ID != "B-1" || source[0].Headline != "null dereference" {
		t.Fatalf("source snapshot = %+v, want attempt 1's finding", source)
	}

	// The next attempt replaces the live findings; the snapshot is stable.
	if err := s.ReplaceFindings(ctx, runID, []Finding{{
		ID: "F-1", RunID: runID, Lens: "correctness", Severity: "follow-up",
		Headline: "new issue", Rationale: "new rationale", Posted: true,
	}}); err != nil {
		t.Fatalf("replace findings: %v", err)
	}
	source, err = s.ListAttemptFindings(ctx, runID, 1)
	if err != nil || len(source) != 1 || source[0].ID != "B-1" {
		t.Fatalf("attempt 1 snapshot changed with the live table: %+v err=%v", source, err)
	}
	if err := s.FinishLatestRunAttempt(ctx, runID, RunAttemptPassed); err != nil {
		t.Fatalf("finish attempt 2: %v", err)
	}
	target, err := s.ListAttemptFindings(ctx, runID, 2)
	if err != nil || len(target) != 1 || target[0].ID != "F-1" {
		t.Fatalf("attempt 2 snapshot = %+v err=%v, want its own finding", target, err)
	}
}

func TestBOOP1006_AttemptComparisonRoundTrips(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)
	for i := 1; i <= 2; i++ {
		if i == 2 {
			if err := s.FinishLatestRunAttempt(ctx, runID, RunAttemptPassed); err != nil {
				t.Fatalf("finish attempt 1: %v", err)
			}
		}
		if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testInputDigest, testConfigDigest, "abc1234")); err != nil {
			t.Fatalf("acquire attempt %d: %v", i, err)
		}
	}
	report := json.RawMessage(`{"kind":"attempt-comparison","counts":{"added":1}}`)
	if err := s.RecordAttemptComparison(ctx, AttemptComparison{
		RunID: runID, TargetAttempt: 2, SourceRunID: runID, SourceAttempt: 1, Report: report,
	}); err != nil {
		t.Fatalf("record comparison: %v", err)
	}
	got, err := s.GetAttemptComparison(ctx, runID, 2)
	if err != nil {
		t.Fatalf("get comparison: %v", err)
	}
	var want, have any
	_ = json.Unmarshal(report, &want)
	_ = json.Unmarshal(got.Report, &have)
	if got.SourceAttempt != 1 || fmt.Sprint(have) != fmt.Sprint(want) {
		t.Errorf("comparison = %+v, want the report and source attempt 1", got)
	}
	list, err := s.ListAttemptComparisons(ctx, runID)
	if err != nil || len(list) != 1 {
		t.Fatalf("list comparisons = %+v err=%v", list, err)
	}
	if _, err := s.GetAttemptComparison(ctx, runID, 9); !errors.Is(err, ErrUnknownAttemptComparison) {
		t.Errorf("unknown comparison err = %v", err)
	}
}

func TestBOOP1006_EmptySourceSnapshotIsAnEmptyArray(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testInputDigest, testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	if err := s.FinishLatestRunAttempt(ctx, runID, RunAttemptPassed); err != nil {
		t.Fatalf("finish: %v", err)
	}
	rows, err := s.ListAttemptFindings(ctx, runID, 1)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if rows == nil {
		t.Fatal("an attempt with no findings must return an empty slice, not nil (the API would encode null)")
	}
	if len(rows) != 0 {
		t.Fatalf("rows = %+v, want empty", rows)
	}
}

func TestBOOP1006_DigestMismatchIsNotAComparisonBaseline(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-7-abc1234"
	seedAttemptRun(t, s, runID)

	// Attempt 1 executes and records a finding.
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testInputDigest, testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("attempt 1: %v", err)
	}
	if err := s.ReplaceFindings(ctx, runID, []Finding{{
		ID: "B-1", RunID: runID, Lens: "correctness", Severity: "blocking",
		Headline: "source finding", Rationale: "source rationale", Posted: true,
	}}); err != nil {
		t.Fatalf("findings: %v", err)
	}
	if err := s.FinishLatestRunAttempt(ctx, runID, RunAttemptPassed); err != nil {
		t.Fatalf("finish attempt 1: %v", err)
	}

	// Attempt 2 starts, then a changed digest marks it mismatch before it
	// replaces the live findings.
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testInputDigest, testConfigDigest, "abc1234")); err != nil {
		t.Fatalf("attempt 2: %v", err)
	}
	if _, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testInputDigest, testConfigDigest, "def5678")); !errors.Is(err, ErrAttemptDigestMismatch) {
		t.Fatalf("mismatch err = %v", err)
	}

	// Attempt 3 must not claim the never-executed attempt 2 as its source,
	// and must not snapshot attempt 1's findings under attempt 2.
	row, _, err := s.AcquireRunAttempt(ctx, runID, attemptDigests(testInputDigest, testConfigDigest, "def5678"))
	if err != nil {
		t.Fatalf("attempt 3: %v", err)
	}
	if row.Attempt != 3 || row.SourceRunID != "" || row.SourceAttempt != 0 {
		t.Fatalf("attempt 3 = %+v, want no source lineage from digest_mismatch", row)
	}
	snapshot, err := s.ListAttemptFindings(ctx, runID, 2)
	if err != nil {
		t.Fatalf("attempt 2 snapshot: %v", err)
	}
	if len(snapshot) != 0 {
		t.Fatalf("attempt 2 snapshot = %+v, want empty; a refused attempt never ran", snapshot)
	}
}
