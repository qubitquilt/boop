package store

// BOOP-534 (#1044): Postgres-backed tests for migration v74 (run_verdicts)
// and store read/write helpers keyed by (run_id, attempt).

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

const testIssueDigest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func TestBOOP534_RunVerdictRoundTripAndIdempotentUpsert(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-42-verdict1"
	seedAttemptRun(t, s, runID)

	want := RunVerdict{
		RunID:   runID,
		Attempt: 1,
		Outcome: VerdictOutcomeNotMet,
		TicketCompletion: DimensionVerdict{
			Met:       true,
			Score:     0.91,
			Threshold: 0.8,
			Source:    VerdictSourceJev,
			Reason:    "All acceptance criteria from #42 are addressed.",
		},
		CodeCorrectness: DimensionVerdict{
			Met:       false,
			Score:     0,
			Threshold: 0.8,
			Source:    VerdictSourceDeterministic,
			Reason:    "1 blocking finding must be resolved.",
		},
		Missing:           []string{"Nil pointer dereference in handler"},
		LinkedIssueRef:    "acme/boop#42",
		LinkedIssueDigest: testIssueDigest,
	}

	if err := s.UpsertRunVerdict(ctx, want); err != nil {
		t.Fatalf("upsert verdict: %v", err)
	}

	got, err := s.GetRunVerdict(ctx, runID, 1)
	if err != nil {
		t.Fatalf("get verdict: %v", err)
	}
	if got.RunID != want.RunID || got.Attempt != want.Attempt || got.Outcome != want.Outcome {
		t.Fatalf("verdict header = %+v, want %+v", got, want)
	}
	if got.TicketCompletion != want.TicketCompletion {
		t.Fatalf("ticket_completion = %+v, want %+v", got.TicketCompletion, want.TicketCompletion)
	}
	if got.CodeCorrectness != want.CodeCorrectness {
		t.Fatalf("code_correctness = %+v, want %+v", got.CodeCorrectness, want.CodeCorrectness)
	}
	if !reflect.DeepEqual(got.Missing, want.Missing) {
		t.Fatalf("missing = %v, want %v", got.Missing, want.Missing)
	}
	if got.LinkedIssueRef != want.LinkedIssueRef || got.LinkedIssueDigest != want.LinkedIssueDigest {
		t.Fatalf("linked issue = (%q, %q), want (%q, %q)", got.LinkedIssueRef, got.LinkedIssueDigest, want.LinkedIssueRef, want.LinkedIssueDigest)
	}
	if got.RecordedAt.IsZero() {
		t.Error("expected non-zero recorded_at")
	}

	// Idempotent update on the same (run_id, attempt).
	want.Outcome = VerdictOutcomeMet
	want.CodeCorrectness.Met = true
	want.CodeCorrectness.Score = 1
	want.CodeCorrectness.Reason = "No blocking code-correctness findings."
	want.Missing = []string{}
	if err := s.UpsertRunVerdict(ctx, want); err != nil {
		t.Fatalf("re-upsert verdict: %v", err)
	}
	updated, err := s.GetRunVerdict(ctx, runID, 1)
	if err != nil {
		t.Fatalf("get updated verdict: %v", err)
	}
	if updated.Outcome != VerdictOutcomeMet || !updated.CodeCorrectness.Met || len(updated.Missing) != 0 {
		t.Fatalf("updated verdict = %+v, want met with empty missing", updated)
	}
}

func TestBOOP534_RunVerdictMultipleAttemptsAndLatest(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-42-multi"
	seedAttemptRun(t, s, runID)

	if _, err := s.GetLatestRunVerdict(ctx, runID); !errors.Is(err, ErrUnknownRunVerdict) {
		t.Fatalf("GetLatestRunVerdict(empty) = %v, want ErrUnknownRunVerdict", err)
	}

	v1 := RunVerdict{
		RunID:            runID,
		Attempt:          1,
		Outcome:          VerdictOutcomeNotMet,
		TicketCompletion: DimensionVerdict{Met: true, Score: 1, Threshold: 0.8, Source: VerdictSourceDeterministic},
		CodeCorrectness:  DimensionVerdict{Met: false, Score: 0, Threshold: 0.8, Source: VerdictSourceDeterministic},
		Missing:          []string{"Missing error check"},
	}
	v2 := RunVerdict{
		RunID:            runID,
		Attempt:          2,
		Outcome:          VerdictOutcomeMet,
		TicketCompletion: DimensionVerdict{Met: true, Score: 1, Threshold: 0.8, Source: VerdictSourceDeterministic},
		CodeCorrectness:  DimensionVerdict{Met: true, Score: 1, Threshold: 0.8, Source: VerdictSourceDeterministic},
		Missing:          []string{},
	}
	if err := s.UpsertRunVerdict(ctx, v1); err != nil {
		t.Fatalf("upsert v1: %v", err)
	}
	if err := s.UpsertRunVerdict(ctx, v2); err != nil {
		t.Fatalf("upsert v2: %v", err)
	}

	latest, err := s.GetLatestRunVerdict(ctx, runID)
	if err != nil {
		t.Fatalf("latest: %v", err)
	}
	if latest.Attempt != 2 || latest.Outcome != VerdictOutcomeMet {
		t.Fatalf("latest = %+v, want attempt 2 met", latest)
	}

	list, err := s.ListRunVerdicts(ctx, runID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(list) != 2 || list[0].Attempt != 1 || list[1].Attempt != 2 {
		t.Fatalf("list = %+v, want attempts [1, 2]", list)
	}
}

func TestBOOP534_RunVerdictValidationAndUnknownRun(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-42-validate"
	seedAttemptRun(t, s, runID)

	base := RunVerdict{
		RunID:            runID,
		Attempt:          1,
		Outcome:          VerdictOutcomeMet,
		TicketCompletion: DimensionVerdict{Met: true, Score: 1, Threshold: 0.8, Source: VerdictSourceDeterministic},
		CodeCorrectness:  DimensionVerdict{Met: true, Score: 1, Threshold: 0.8, Source: VerdictSourceDeterministic},
	}

	cases := []struct {
		name   string
		mutate func(v *RunVerdict)
	}{
		{"empty run_id", func(v *RunVerdict) { v.RunID = "" }},
		{"attempt zero", func(v *RunVerdict) { v.Attempt = 0 }},
		{"bad outcome", func(v *RunVerdict) { v.Outcome = "maybe" }},
		{"bad digest", func(v *RunVerdict) { v.LinkedIssueDigest = "not-sha256" }},
		{"threshold below floor", func(v *RunVerdict) { v.TicketCompletion.Threshold = 0.2 }},
		{"threshold above ceiling", func(v *RunVerdict) { v.CodeCorrectness.Threshold = 0.99 }},
		{"score out of range", func(v *RunVerdict) { v.CodeCorrectness.Score = 1.5 }},
		{"unknown source", func(v *RunVerdict) { v.TicketCompletion.Source = "magic" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			v := base
			tc.mutate(&v)
			if err := s.UpsertRunVerdict(ctx, v); err == nil {
				t.Errorf("%s: expected error, got nil", tc.name)
			}
		})
	}

	unknown := base
	unknown.RunID = "nonexistent-run"
	if err := s.UpsertRunVerdict(ctx, unknown); !errors.Is(err, ErrUnknownRun) {
		t.Fatalf("unknown run err = %v, want ErrUnknownRun", err)
	}
}
