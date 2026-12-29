package store

// BOOP-26 / #461: the ladder is a contract between the
// public pricing page (docs/pricing.md) and the receiver
// code. These tests pin the contract so the two can only
// drift together, including the storage quotas, priority
// classes, and platform-token budgets every tier stamps.

import (
	"testing"
)

// TestPlanLadder_PinsDocumentedNumbers mirrors the tier
// table in docs/pricing.md. Change both in the same commit.
func TestPlanLadder_PinsDocumentedNumbers(t *testing.T) {
	cases := []struct {
		plan     TenantPlan
		wantSpec PlanSpec
	}{
		{
			plan: PlanFree,
			wantSpec: PlanSpec{
				Plan:                 PlanFree,
				DisplayName:          "Free",
				MonthlyPriceUSD:      0,
				PriorityClass:        "boop-low",
				StorageQuotaGB:       1,
				PlatformTokenBudgetUSD: 0,
			},
		},
		{
			plan: PlanTeam,
			wantSpec: PlanSpec{
				Plan:                 PlanTeam,
				DisplayName:          "Team",
				MonthlyPriceUSD:      100,
				PriorityClass:        "boop-medium",
				StorageQuotaGB:       30,
				PlatformTokenBudgetUSD: 50,
			},
		},
		{
			plan: PlanBusiness,
			wantSpec: PlanSpec{
				Plan:                 PlanBusiness,
				DisplayName:          "Business",
				MonthlyPriceUSD:      400,
				PriorityClass:        "boop-medium",
				StorageQuotaGB:       100,
				PlatformTokenBudgetUSD: 200,
			},
		},
		{
			plan: PlanEnterprise,
			wantSpec: PlanSpec{
				Plan:          PlanEnterprise,
				DisplayName:   "Enterprise",
				PriorityClass: "boop-high",
				// Price, storage, and allowance are custom:
				// zero here means operator-set.
			},
		},
	}
	for _, tc := range cases {
		got := PlanSpecFor(tc.plan)
		want := tc.wantSpec
		if got.Plan != want.Plan {
			t.Errorf("%s: plan = %q, want %q", tc.plan, got.Plan, want.Plan)
		}
		if got.DisplayName != want.DisplayName {
			t.Errorf("%s: display_name = %q, want %q", tc.plan, got.DisplayName, want.DisplayName)
		}
		if got.MonthlyPriceUSD != want.MonthlyPriceUSD {
			t.Errorf("%s: price = %d, want %d", tc.plan, got.MonthlyPriceUSD, want.MonthlyPriceUSD)
		}
		if got.PriorityClass != want.PriorityClass {
			t.Errorf("%s: priority_class = %q, want %q", tc.plan, got.PriorityClass, want.PriorityClass)
		}
		if got.StorageQuotaGB != want.StorageQuotaGB {
			t.Errorf("%s: storage = %d, want %d", tc.plan, got.StorageQuotaGB, want.StorageQuotaGB)
		}
		if got.PlatformTokenBudgetUSD != want.PlatformTokenBudgetUSD {
			t.Errorf("%s: token budget = %d, want %d", tc.plan, got.PlatformTokenBudgetUSD, want.PlatformTokenBudgetUSD)
		}
	}
}

// TestPlanLadder_UnknownPlanFallsBackToFree: a hand-edited
// plan value must degrade to the cheapest tier's settings,
// never to a high-priority or deep-review shape.
func TestPlanLadder_UnknownPlanFallsBackToFree(t *testing.T) {
	for _, plan := range []TenantPlan{"", "platinum", "FREE", "solo legacy"} {
		got := PlanSpecFor(plan)
		if got.Plan != PlanFree {
			t.Errorf("PlanSpecFor(%q): plan = %q, want free fallback", plan, got.Plan)
		}
		if got.PriorityClass != "boop-low" {
			t.Errorf("PlanSpecFor(%q): %+v, want the free settings", plan, got)
		}
	}
}

// TestPlanLadder_PaidTiersHaveStorageQuotas keeps the
// custom-quota sentinel on Enterprise only.
func TestPlanLadder_PaidTiersHaveStorageQuotas(t *testing.T) {
	for _, spec := range PlanLadder() {
		if spec.Plan == PlanEnterprise {
			continue
		}
		if spec.StorageQuotaGB <= 0 {
			t.Errorf("%s: storage = %d; a paid tier must never carry the custom-quota sentinel", spec.Plan, spec.StorageQuotaGB)
		}
	}
}

// TestPlanLadder_PriorityClassesExist: the names the ladder
// stamps into tenants.priority_class must match the
// PriorityClass resources the cluster actually defines
// (apps/k8s/base/priority-class.yaml). The receiver's
// resolver defaults to boop-low when the column is NULL,
// so a typo here would only show up as Jobs rejected by
// the API server.
func TestPlanLadder_PriorityClassesExist(t *testing.T) {
	allowed := map[string]bool{
		"boop-low":    true,
		"boop-medium": true,
		"boop-high":   true,
	}
	for _, spec := range PlanLadder() {
		if !allowed[spec.PriorityClass] {
			t.Errorf("%s: priority_class %q is not defined in apps/k8s/base/priority-class.yaml", spec.Plan, spec.PriorityClass)
		}
	}
}

// --- BOOP-329: the review-depth ladder -------------------------------

// TestDepthLadder_PinsTheTiers pins the depth table. The order is
// the order the billing surface renders, and the ranks are what
// "a plan buys every depth up to its own" is computed from.
func TestDepthLadder_PinsTheTiers(t *testing.T) {
	ladder := DepthLadder()
	if len(ladder) != 3 {
		t.Fatalf("depth ladder: want 3 rungs, got %d", len(ladder))
	}
	want := []DepthSpec{
		{Depth: ReviewDepthBase, DisplayName: "Base", Rank: 1},
		{Depth: ReviewDepthPlus, DisplayName: "Plus", Rank: 2},
		{Depth: ReviewDepthApex, DisplayName: "Apex", Rank: 3},
	}
	for i, spec := range want {
		if ladder[i] != spec {
			t.Errorf("depth ladder[%d]: want %+v, got %+v", i, spec, ladder[i])
		}
	}
}

// TestDepthSpecFor_UnknownFallsBackToBase pins the safe answer for
// a value nobody recognises: the shallowest, cheapest review.
func TestDepthSpecFor_UnknownFallsBackToBase(t *testing.T) {
	if got := DepthSpecFor(ReviewDepth("apocalypse")); got.Depth != ReviewDepthBase {
		t.Errorf("unknown depth: want base, got %q", got.Depth)
	}
	if got := DepthSpecFor(""); got.Depth != ReviewDepthBase {
		t.Errorf("empty depth: want base, got %q", got.Depth)
	}
	if got := DepthSpecFor(ReviewDepthApex); got.Depth != ReviewDepthApex {
		t.Errorf("apex: want apex, got %q", got.Depth)
	}
}

// TestPlanAllowsDepth pins the plan -> depth mapping. A plan buys
// every depth up to its own, and no deeper one.
func TestPlanAllowsDepth(t *testing.T) {
	cases := []struct {
		plan     TenantPlan
		want     []ReviewDepth
		notWant  []ReviewDepth
		maxDepth ReviewDepth
	}{
		{
			plan:     PlanFree,
			want:     []ReviewDepth{ReviewDepthBase},
			notWant:  []ReviewDepth{ReviewDepthPlus, ReviewDepthApex},
			maxDepth: ReviewDepthBase,
		},
		{
			plan:     PlanTeam,
			want:     []ReviewDepth{ReviewDepthBase, ReviewDepthPlus},
			notWant:  []ReviewDepth{ReviewDepthApex},
			maxDepth: ReviewDepthPlus,
		},
		{
			plan:     PlanBusiness,
			want:     []ReviewDepth{ReviewDepthBase, ReviewDepthPlus, ReviewDepthApex},
			notWant:  nil,
			maxDepth: ReviewDepthApex,
		},
		{
			plan:     PlanEnterprise,
			want:     []ReviewDepth{ReviewDepthBase, ReviewDepthPlus, ReviewDepthApex},
			notWant:  nil,
			maxDepth: ReviewDepthApex,
		},
	}
	for _, c := range cases {
		spec := PlanSpecFor(c.plan)
		if spec.MaxReviewDepth != c.maxDepth {
			t.Errorf("%s: max depth: want %q, got %q", c.plan, c.maxDepth, spec.MaxReviewDepth)
		}
		for _, d := range c.want {
			if !spec.AllowsDepth(d) {
				t.Errorf("%s: should allow %q", c.plan, d)
			}
		}
		for _, d := range c.notWant {
			if spec.AllowsDepth(d) {
				t.Errorf("%s: should not allow %q", c.plan, d)
			}
		}
		depths := spec.ReviewDepths()
		if len(depths) != len(c.want) {
			t.Errorf("%s: depths: want %v, got %v", c.plan, c.want, depths)
			continue
		}
		for i, d := range c.want {
			if depths[i] != d {
				t.Errorf("%s: depths[%d]: want %q, got %q", c.plan, i, d, depths[i])
			}
		}
	}
}

// TestPlanLadder_AutoFixGate pins the #465 tier gate:
// auto-fix (the write profile) is a paid-tier property.
func TestPlanLadder_AutoFixGate(t *testing.T) {
	want := map[TenantPlan]bool{
		PlanFree:       false,
		PlanTeam:       true,
		PlanBusiness:   true,
		PlanEnterprise: true,
	}
	for plan, eligible := range want {
		if got := PlanSpecFor(plan).AutoFixEligible; got != eligible {
			t.Errorf("%s: AutoFixEligible = %v, want %v", plan, got, eligible)
		}
	}
	// #463 retention windows ride the same ladder.
	retention := map[TenantPlan]int{
		PlanFree:       30,
		PlanTeam:       90,
		PlanBusiness:   365,
		PlanEnterprise: 0,
	}
	for plan, days := range retention {
		if got := PlanSpecFor(plan).IntelligenceRetentionDays; got != days {
			t.Errorf("%s: IntelligenceRetentionDays = %d, want %d", plan, got, days)
		}
	}
}

// TestDepthLadder_ReturnsACopy pins that a caller cannot mutate the
// table the next caller reads.
func TestDepthLadder_ReturnsACopy(t *testing.T) {
	ladder := DepthLadder()
	ladder[0].DisplayName = "mutated"
	if DepthLadder()[0].DisplayName != "Base" {
		t.Error("the depth ladder must not be mutable through its return value")
	}
}

// TestAllowsDepth_UnknownDepthIsNotAllowed pins the miss check:
// an unrecognized depth is not something any plan buys. The
// comparison alone would say "yes" for every plan, because
// DepthSpecFor resolves the unknown value to base.
func TestAllowsDepth_UnknownDepthIsNotAllowed(t *testing.T) {
	for _, plan := range []TenantPlan{PlanFree, PlanTeam, PlanBusiness, PlanEnterprise} {
		spec := PlanSpecFor(plan)
		if spec.AllowsDepth(ReviewDepth("apexx")) {
			t.Errorf("%s: an unknown depth must not be allowed", plan)
		}
		if spec.AllowsDepth(ReviewDepth("")) {
			t.Errorf("%s: an empty depth must not be allowed", plan)
		}
	}
}
