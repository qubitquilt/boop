package store

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

func TestBOOP563_ValidateCriterionThreshold(t *testing.T) {
	for _, v := range []float64{0.5, 0.8, 0.95} {
		if err := ValidateCriterionThreshold(v); err != nil {
			t.Errorf("ValidateCriterionThreshold(%v) = %v, want nil", v, err)
		}
	}

	cases := []struct {
		name     string
		value    float64
		wantTerm string
	}{
		{"below floor", 0.49, "floor"},
		{"zero", 0, "floor"},
		{"negative", -0.2, "floor"},
		{"above ceiling", 0.96, "ceiling"},
		{"one", 1.0, "ceiling"},
		{"NaN", math.NaN(), "not finite"},
		{"positive Inf", math.Inf(1), "not finite"},
		{"negative Inf", math.Inf(-1), "not finite"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateCriterionThreshold(tc.value)
			if !errors.Is(err, ErrThresholdOutOfBounds) {
				t.Fatalf("ValidateCriterionThreshold(%v) = %v, want ErrThresholdOutOfBounds", tc.value, err)
			}
			msg := err.Error()
			if !strings.Contains(msg, tc.wantTerm) {
				t.Errorf("error %q does not contain %q", msg, tc.wantTerm)
			}
			if !strings.Contains(msg, "[0.5, 0.95]") {
				t.Errorf("error %q does not name allowed range [0.5, 0.95]", msg)
			}
		})
	}
}

func TestBOOP563_TenantBoundsHelpers(t *testing.T) {
	tb := TenantThresholdBounds()
	if tb.Floor != 0.5 || tb.Ceiling != 0.95 || tb.Default != 0.8 {
		t.Fatalf("TenantThresholdBounds() = %+v, want floor=0.5 ceiling=0.95 default=0.8", tb)
	}
	if tb.Source != "apps/runner/src/lib/decisions/policy.ts" {
		t.Fatalf("TenantThresholdBounds().Source = %q, want apps/runner/src/lib/decisions/policy.ts", tb.Source)
	}

	rb := TenantRoutingBounds()
	if !rb.TenantMayDisableEnabledRows {
		t.Error("expected TenantMayDisableEnabledRows to be true")
	}
	if rb.TenantMayRepointProfile || rb.TenantMayEnableDisabledRows || rb.TenantMayAddUnknownEventRows || rb.TenantMayAddStages {
		t.Fatalf("unexpectedly permissive RoutingBounds: %+v", rb)
	}
}

func TestBOOP563_RunVerdictWrapsBothSentinelsOnThresholdViolation(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-boop-42-bounds"
	seedAttemptRun(t, s, runID)

	base := RunVerdict{
		RunID:            runID,
		Attempt:          1,
		Outcome:          VerdictOutcomeMet,
		TicketCompletion: DimensionVerdict{Met: true, Score: 1, Threshold: CriterionThresholdDefault, Source: VerdictSourceDeterministic},
		CodeCorrectness:  DimensionVerdict{Met: true, Score: 1, Threshold: CriterionThresholdDefault, Source: VerdictSourceDeterministic},
	}

	for _, tc := range []struct {
		name     string
		mutate   func(*RunVerdict)
		wantTerm string
	}{
		{"ticket_completion below floor", func(v *RunVerdict) { v.TicketCompletion.Threshold = 0.4 }, "floor"},
		{"code_correctness above ceiling", func(v *RunVerdict) { v.CodeCorrectness.Threshold = 0.99 }, "ceiling"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := base
			tc.mutate(&v)
			err := s.UpsertRunVerdict(ctx, v)
			if !errors.Is(err, ErrInvalidRunVerdict) {
				t.Errorf("err = %v, want ErrInvalidRunVerdict", err)
			}
			if !errors.Is(err, ErrThresholdOutOfBounds) {
				t.Errorf("err = %v, want ErrThresholdOutOfBounds", err)
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantTerm) || !strings.Contains(err.Error(), "[0.5, 0.95]") {
				t.Errorf("err = %v, want %q and [0.5, 0.95]", err, tc.wantTerm)
			}
		})
	}
}

func TestBOOP563_ThresholdConstantsMatchRunnerPolicy(t *testing.T) {
	policyPath := filepath.Join("..", "..", "..", "runner", "src", "lib", "decisions", "policy.ts")
	raw, err := os.ReadFile(policyPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			t.Skipf("runner policy file not present at %s", policyPath)
		}
		t.Fatalf("read %s: %v", policyPath, err)
	}
	src := string(raw)
	for _, tc := range []struct {
		tsName string
		goVal  float64
	}{
		{"CRITERION_THRESHOLD_FLOOR", CriterionThresholdFloor},
		{"CRITERION_THRESHOLD_CEILING", CriterionThresholdCeiling},
		{"DEFAULT_CRITERION_THRESHOLD", CriterionThresholdDefault},
	} {
		re := regexp.MustCompile(`export const ` + tc.tsName + `\s*=\s*([0-9]+(?:\.[0-9]+)?)`)
		m := re.FindStringSubmatch(src)
		if m == nil {
			t.Fatalf("constant %s not found in %s", tc.tsName, policyPath)
		}
		tsVal, err := strconv.ParseFloat(m[1], 64)
		if err != nil {
			t.Fatalf("parse %s=%q: %v", tc.tsName, m[1], err)
		}
		if tsVal != tc.goVal {
			t.Errorf("%s mismatch: runner=%v, receiver=%v", tc.tsName, tsVal, tc.goVal)
		}
	}
}
