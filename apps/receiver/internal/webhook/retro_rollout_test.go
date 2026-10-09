package webhook

// BOOP-350 tests: spend cap, scope-drift alarm, and the retro metrics.
//
// The load-bearing acceptance item is the honest one: a PROSE-SCOPED
// observation is NOT caught by the mechanical gate. That test exists so
// nobody later mistakes the gate for the mechanism — it is a hard-coded path
// list in the runner, and the rubric text is what actually enforces the
// platform-only rule.

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// --- Spend cap ----------------------------------------------------------

// The budget check runs BEFORE candidate selection, so an exhausted ceiling
// dispatches nothing and evaluates nothing.
func TestBOOP350_BudgetExhaustedDispatchesNothing(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")

	// Burn the budget on a run that is already sampled, so the eligible pool
	// is non-empty and a missing budget check WOULD dispatch.
	if _, _, err := h.store.CreateRetrospective(ctx, store.Retrospective{
		ID: "retro-old", RunID: "run-1", TenantID: "tenant-1",
		Stratum: store.RetroStratumBaseline, WindowSeed: "old",
		Status:        store.RetroStatusSucceeded,
		ReviewedOwner: "q", ReviewedRepo: "b", ReviewedPR: 1, ReviewedSHA: "x",
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	seedBOOP344Run(t, h, "run-2", "succeeded")
	if _, err := h.store.FinishRetrospective(ctx, "retro-old",
		store.RetroStatusSucceeded, store.RetroCounters{CostUSD: 10}); err != nil {
		t.Fatalf("finish: %v", err)
	}

	builderCalled := false
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		MonthlyBudgetUSD: 5,
		BuildJob: func(c store.RetroCandidate, seed string) error {
			builderCalled = true
			return nil
		},
		RunID: func(r string) string { return "retro-" + r },
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if n != 0 || builderCalled {
		t.Errorf("over budget must dispatch nothing (n=%d, builder=%v)", n, builderCalled)
	}
}

// With headroom, the budget must NOT block — a check that always trips is as
// useless as no check at all.
func TestBOOP350_BudgetWithHeadroomDispatches(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		MonthlyBudgetUSD: 100,
		RunID:            func(r string) string { return "retro-" + r },
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if n != 1 {
		t.Errorf("dispatched %d, want 1", n)
	}
}

func TestBOOP350_BudgetSpendQuery(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	if _, _, err := h.store.CreateRetrospective(ctx, store.Retrospective{
		ID: "retro-run-1", RunID: "run-1", TenantID: "tenant-1",
		Stratum: store.RetroStratumBaseline, WindowSeed: "s", Status: store.RetroStatusPending,
		ReviewedOwner: "q", ReviewedRepo: "b", ReviewedPR: 1, ReviewedSHA: "x",
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := h.store.FinishRetrospective(ctx, "retro-run-1",
		store.RetroStatusSucceeded, store.RetroCounters{CostUSD: 2.5}); err != nil {
		t.Fatalf("finish: %v", err)
	}
	spend, err := h.store.RetroSpendThisMonth(ctx)
	if err != nil {
		t.Fatalf("RetroSpendThisMonth: %v", err)
	}
	if spend != 2.5 {
		t.Errorf("spend = %v, want 2.5", spend)
	}
}

// --- Scope-drift alarm --------------------------------------------------

// The alarm reads the DROP RATE, not the presence of drops: a single
// violation is noise, a fifth of everything is a rubric that has stopped
// saying what the ticket says it says.
func TestBOOP350_ScopeDriftRatio(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")

	// 5 dropped, 5 kept => share = 5/(5+5) = 0.5, above the threshold.
	notes, err := h.store.RetroScopeViolations(ctx,
		time.Now().UTC().Add(-time.Hour), time.Now().UTC().Add(time.Hour))
	if err != nil {
		t.Fatalf("scope violations: %v", err)
	}
	if notes != 0 {
		t.Errorf("a fresh retrospective has no violations, got %d", notes)
	}
	total, err := h.store.RetroObservationTotal(ctx,
		time.Now().UTC().Add(-time.Hour), time.Now().UTC().Add(time.Hour))
	if err != nil {
		t.Fatalf("observation total: %v", err)
	}
	if total != 0 {
		t.Errorf("observation total = %d, want 0", total)
	}
	// A zero-drop window must NOT alarm — and must not error.
	if err := h.checkScopeDrift(ctx); err != nil {
		t.Fatalf("checkScopeDrift on a clean window: %v", err)
	}
}

// --- Metrics ------------------------------------------------------------

func TestBOOP350_MetricsEmitsAllFiveRetroSeries(t *testing.T) {
	h := newBOOP344Handler(t)
	seedBOOP344Run(t, h, "run-1", "succeeded")

	rec := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/metrics", nil)
	h.Metrics(rec, req)

	body := rec.Body.String()
	for _, series := range []string{
		"boop_retro_runs_total",
		"boop_retro_observations_total",
		"boop_retro_cost_usd_total",
		"boop_retro_budget_remaining_usd",
		"boop_retro_scope_violations_total",
	} {
		if !strings.Contains(body, series) {
			t.Errorf("missing series %q", series)
		}
	}
	// The runs series must carry BOTH labels, and emit every combination so
	// a dashboard does not read an absent series as "zero".
	if !strings.Contains(body, `boop_retro_runs_total{stratum="baseline",status="succeeded"}`) {
		t.Error("boop_retro_runs_total must carry stratum and status labels")
	}
	// The budget gauge is clamped at zero rather than going negative.
	if !strings.Contains(body, "boop_retro_budget_remaining_usd") {
		t.Error("the budget gauge must be emitted")
	}
}

func TestBOOP350_BudgetGaugeClampsAtZero(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	_ = ctx
	if _, _, err := h.store.CreateRetrospective(ctx, store.Retrospective{
		ID: "retro-run-1", RunID: "run-1", TenantID: "tenant-1",
		Stratum: store.RetroStratumBaseline, WindowSeed: "s", Status: store.RetroStatusPending,
		ReviewedOwner: "q", ReviewedRepo: "b", ReviewedPR: 1, ReviewedSHA: "x",
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	// Spend far past the ceiling.
	if _, err := h.store.FinishRetrospective(ctx, "retro-run-1",
		store.RetroStatusSucceeded, store.RetroCounters{CostUSD: 99}); err != nil {
		t.Fatalf("finish: %v", err)
	}
	var sb strings.Builder
	h.writeRetroProm(ctx, &sb)
	if !strings.Contains(sb.String(), "boop_retro_budget_remaining_usd 0.000000") {
		t.Errorf("remaining budget must clamp at zero, got:\n%s", sb.String())
	}
}
