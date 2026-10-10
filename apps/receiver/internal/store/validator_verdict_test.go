package store

// BOOP-348 tests: the validator's verdict and reason.
//
// The load-bearing assertion is the fail-forward one: a run whose validator
// threw must record `unavailable` on every finding, whatever the runner
// claimed. Without it, a retrospective cannot tell an earned confirmation
// from a default one, which is the whole point of the column.

import (
	"context"
	"testing"
)

func str(s string) *string { return &s }

// A validator-available run keeps its verdict and reason.
func TestBOOP342_ValidatorVerdictAndReasonRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")

	if err := s.ReplaceFindings(ctx, "run-1", []Finding{
		{
			ID: "B-1", Lens: "correctness", Severity: "blocking",
			Headline: "t", Rationale: "r", Posted: true,
			ValidatorVerdict: ValidatorVerdictConfirmed,
			ValidatorReason:  str("the caller does not guard this"),
		},
		{
			ID: "B-2", Lens: "correctness", Severity: "follow-up",
			Headline: "t", Rationale: "r", Posted: true,
			ValidatorVerdict: ValidatorVerdictRevised,
			ValidatorReason:  str("real, but a nit"),
		},
	}); err != nil {
		t.Fatalf("ReplaceFindings: %v", err)
	}
	got, err := s.ListFindings(ctx, "run-1")
	if err != nil {
		t.Fatalf("ListFindings: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("want 2 rows, got %d", len(got))
	}
	for _, f := range got {
		switch f.ID {
		case "B-1":
			if f.ValidatorVerdict != ValidatorVerdictConfirmed {
				t.Errorf("B-1 verdict = %q, want confirmed", f.ValidatorVerdict)
			}
			if f.ValidatorReason == nil || *f.ValidatorReason != "the caller does not guard this" {
				t.Errorf("B-1 reason did not round-trip: %v", f.ValidatorReason)
			}
		case "B-2":
			if f.ValidatorVerdict != ValidatorVerdictRevised {
				t.Errorf("B-2 verdict = %q, want revised", f.ValidatorVerdict)
			}
		}
	}
}

// THE fail-forward case. The validator fails forward: any failure confirms
// every finding with the fallback reason (validate.ts:162). The store must
// rewrite the verdict to `unavailable` regardless of what the runner sent,
// because the confirmation was not earned.
func TestBOOP342_FallbackReasonBecomesUnavailable(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")

	// The runner said "confirmed" AND carried the fallback reason.
	if err := s.ReplaceFindings(ctx, "run-1", []Finding{
		{
			ID: "B-1", Lens: "l", Severity: "blocking",
			Headline: "t", Rationale: "r", Posted: true,
			ValidatorVerdict: ValidatorVerdictConfirmed,
			ValidatorReason:  str(ValidatorFallbackReason),
		},
	}); err != nil {
		t.Fatalf("ReplaceFindings: %v", err)
	}
	got, _ := s.ListFindings(ctx, "run-1")
	if len(got) != 1 {
		t.Fatalf("want 1 row, got %d", len(got))
	}
	if got[0].ValidatorVerdict != ValidatorVerdictUnavailable {
		t.Errorf("verdict = %q, want %q — a fallback confirmation was not earned",
			got[0].ValidatorVerdict, ValidatorVerdictUnavailable)
	}
}

// Even a runner that sent NO verdict is marked unavailable when the reason
// is the fallback: the reason alone is enough evidence.
func TestBOOP342_FallbackReasonWinsOverAbsentVerdict(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")
	if err := s.ReplaceFindings(ctx, "run-1", []Finding{
		{
			ID: "B-1", Lens: "l", Severity: "blocking",
			Headline: "t", Rationale: "r", Posted: true,
			ValidatorReason: str(ValidatorFallbackReason),
		},
	}); err != nil {
		t.Fatalf("ReplaceFindings: %v", err)
	}
	got, _ := s.ListFindings(ctx, "run-1")
	if len(got) != 1 {
		t.Fatalf("want 1 row, got %d", len(got))
	}
	if got[0].ValidatorVerdict != ValidatorVerdictUnavailable {
		t.Errorf("verdict = %q, want unavailable", got[0].ValidatorVerdict)
	}
}

// A runner predating BOOP-348 sends neither field. Both columns must stay
// empty rather than gaining a placeholder that reads as a verdict.
func TestBOOP342_AbsentFieldsLeaveColumnsEmpty(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")
	if err := s.ReplaceFindings(ctx, "run-1", []Finding{
		{ID: "B-1", Lens: "l", Severity: "blocking", Headline: "t", Rationale: "r", Posted: true},
	}); err != nil {
		t.Fatalf("ReplaceFindings: %v", err)
	}
	got, _ := s.ListFindings(ctx, "run-1")
	if len(got) != 1 {
		t.Fatalf("want 1 row, got %d", len(got))
	}
	if got[0].ValidatorVerdict != "" {
		t.Errorf("verdict = %q, want empty", got[0].ValidatorVerdict)
	}
	if got[0].ValidatorReason != nil {
		t.Errorf("reason = %v, want nil", got[0].ValidatorReason)
	}
}

func TestBOOP342_NormalizeValidatorVerdict(t *testing.T) {
	cases := []struct{ verdict, reason, want string }{
		// The four valid values pass through.
		{ValidatorVerdictConfirmed, "", ValidatorVerdictConfirmed},
		{ValidatorVerdictRejected, "weak", ValidatorVerdictRejected},
		{ValidatorVerdictRevised, "", ValidatorVerdictRevised},
		{ValidatorVerdictUnavailable, "", ValidatorVerdictUnavailable},
		// The fallback reason overrides whatever was claimed.
		{ValidatorVerdictConfirmed, ValidatorFallbackReason, ValidatorVerdictUnavailable},
		{ValidatorVerdictRevised, ValidatorFallbackReason, ValidatorVerdictUnavailable},
		{"", ValidatorFallbackReason, ValidatorVerdictUnavailable},
		// Unknown strings are dropped, not coerced.
		{"maybe", "some reason", ""},
		{"CONFIRMED", "", ""},
		{"confirmed ", "", ""},
		// A real reason keeps the runner's verdict.
		{ValidatorVerdictConfirmed, "the guard is genuinely absent", ValidatorVerdictConfirmed},
		{"", "no verdict was sent", ""},
	}
	for _, tc := range cases {
		if got := NormalizeValidatorVerdict(tc.verdict, tc.reason); got != tc.want {
			t.Errorf("NormalizeValidatorVerdict(%q, %q) = %q, want %q",
				tc.verdict, tc.reason, got, tc.want)
		}
	}
}

func TestBOOP342_ValidValidatorVerdict(t *testing.T) {
	for _, ok := range []string{ValidatorVerdictConfirmed, ValidatorVerdictRejected,
		ValidatorVerdictRevised, ValidatorVerdictUnavailable, ""} {
		if !ValidValidatorVerdict(ok) {
			t.Errorf("ValidValidatorVerdict(%q) = false", ok)
		}
	}
	for _, bad := range []string{"Confirmed", "passed", "unknown", "confirmed\n"} {
		if ValidValidatorVerdict(bad) {
			t.Errorf("ValidValidatorVerdict(%q) = true", bad)
		}
	}
}

// The DB is the last line of defence against a bad verdict reaching the
// rollup, so assert it rejects rather than trusting Go alone.
func TestBOOP342_ValidatorVerdictCheckIsAtTheDB(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedRun(t, s, "run-1")
	if err := s.ReplaceFindings(ctx, "run-1", []Finding{
		{ID: "B-1", Lens: "l", Severity: "blocking", Headline: "t", Rationale: "r", Posted: true},
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	_, err := s.DB().ExecContext(ctx, `
		UPDATE findings SET validator_verdict = 'definitely-confirmed' WHERE run_id = 'run-1'
	`)
	if err == nil {
		t.Fatal("expected the CHECK to reject an unknown validator_verdict")
	}
}

// The fallback sentinel is a cross-language constant. If either side moves
// it, the normalization silently stops firing.
func TestBOOP342_FallbackSentinelIsTheDocumentedString(t *testing.T) {
	if ValidatorFallbackReason != "validator unavailable" {
		t.Errorf("ValidatorFallbackReason = %q; must stay byte-identical to "+
			"VALIDATOR_FALLBACK_REASON in apps/runner/src/lib/validate.ts",
			ValidatorFallbackReason)
	}
}
