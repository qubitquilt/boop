package store

// BOOP-260: the ladder is a contract between the public
// pricing page (docs/pricing.md) and the enforcement code.
// These tests pin the contract so the two can only drift
// together, and guard the two failure modes that would be
// expensive in production: a paid tier that silently ships
// uncapped (DailyReviewLimit 0 reads as "no cap" in
// BOOP-231) and a priority class the API server does not
// recognise.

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
			plan: PlanSolo,
			wantSpec: PlanSpec{
				Plan:             PlanSolo,
				DisplayName:      "Solo",
				MonthlyPriceUSD:  15,
				PriorityClass:    "boop-low",
				StorageQuotaGB:   1,
				DailyReviewLimit: 5,
			},
		},
		{
			plan: PlanPowerSolo,
			wantSpec: PlanSpec{
				Plan:             PlanPowerSolo,
				DisplayName:      "Power Solo",
				MonthlyPriceUSD:  100,
				PriorityClass:    "boop-medium",
				StorageQuotaGB:   30,
				DailyReviewLimit: 50,
			},
		},
		{
			plan: PlanTeam,
			wantSpec: PlanSpec{
				Plan:             PlanTeam,
				DisplayName:      "Team",
				MonthlyPriceUSD:  400,
				PriorityClass:    "boop-medium",
				StorageQuotaGB:   100,
				DailyReviewLimit: 200,
				MultiUser:        true,
			},
		},
		{
			plan: PlanEnterprise,
			wantSpec: PlanSpec{
				Plan:          PlanEnterprise,
				DisplayName:   "Enterprise",
				PriorityClass: "boop-high",
				MultiUser:     true,
				// Price / storage / caps are custom:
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
		if got.DailyReviewLimit != want.DailyReviewLimit {
			t.Errorf("%s: daily cap = %d, want %d", tc.plan, got.DailyReviewLimit, want.DailyReviewLimit)
		}
		if got.MultiUser != want.MultiUser {
			t.Errorf("%s: multi_user = %v, want %v", tc.plan, got.MultiUser, want.MultiUser)
		}
	}
}

// TestPlanLadder_UnknownPlanFallsBackToSolo: a hand-edited
// plan value must degrade to the cheapest tier's limits,
// never to something uncapped or high-priority.
func TestPlanLadder_UnknownPlanFallsBackToSolo(t *testing.T) {
	for _, plan := range []TenantPlan{"", "platinum", "SOLO", "solo legacy"} {
		got := PlanSpecFor(plan)
		if got.Plan != PlanSolo {
			t.Errorf("PlanSpecFor(%q): plan = %q, want solo fallback", plan, got.Plan)
		}
		if got.DailyReviewLimit != 5 || got.PriorityClass != "boop-low" {
			t.Errorf("PlanSpecFor(%q): %+v, want the solo limits", plan, got)
		}
	}
}

// TestPlanLadder_PaidTiersAreCapped: the enforcement path
// treats DailyReviewLimit <= 0 as uncapped (BOOP-231), so
// the self-serve tiers must never ship a zero cap — that
// would silently un-limit every new tenant on the plan.
// Enterprise is the deliberate exception: its caps are
// negotiated and operator-set.
func TestPlanLadder_PaidTiersAreCapped(t *testing.T) {
	for _, spec := range PlanLadder() {
		if spec.Plan == PlanEnterprise {
			continue
		}
		if spec.DailyReviewLimit <= 0 {
			t.Errorf("%s: daily cap = %d; a paid tier must never be uncapped", spec.Plan, spec.DailyReviewLimit)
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
