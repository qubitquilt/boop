package store

// BOOP-260: the pricing ladder as code. The four tiers and
// their per-plan limits live in one table so every writer
// of the tenants table — the BOOP-241 onboarding path, the
// BOOP-212e homelab seed, and the future BOOP-273 config
// API — stamps the same numbers the public pricing page
// (docs/pricing.md) advertises. Before this table the
// onboarding path hardcoded plan=solo / boop-low / 10 GB /
// no cap, and a tenant the operator never tuned ran with
// no daily limit at all (BOOP-231 treats <=0 as uncapped).
//
// The money side of the ladder ($/mo, break-even volumes,
// the $0.10 per-review compute cost and the 50% gross-
// margin floor) lives in docs/pricing.md; this file holds
// the enforcement side that maps onto the tenants table.

// PlanSpec is one rung of the pricing ladder: the public
// identity of the tier plus the limits the receiver
// enforces. The zero-value is meaningless — read specs
// through PlanSpecFor, never by hand.
type PlanSpec struct {
	// Plan is the tenants.plan value this spec describes.
	Plan TenantPlan
	// DisplayName is the human tier name for the billing
	// surface (BOOP-285c).
	DisplayName string
	// MonthlyPriceUSD is the list price. 0 means custom
	// pricing (Enterprise) — the doc says "contact us",
	// the invoice says whatever the deal says.
	MonthlyPriceUSD int
	// PriorityClass is stamped onto tenants.priority_class
	// and from there onto every review Job
	// (BOOP-230 / BOOP-231). The names must exist in the
	// cluster (apps/k8s/base/priority-class.yaml).
	PriorityClass string
	// StorageQuotaGB is tenants.storage_quota_gb — the PVC
	// size the onboarding controller requests per repo
	// (BOOP-214). 0 means custom (Enterprise): the
	// operator sets the column by hand; nothing in this
	// package may auto-apply a 0 quota to a PVC.
	StorageQuotaGB int
	// DailyReviewLimit is tenants.daily_review_limit, the
	// BOOP-231 cap. 0 means uncapped in the enforcement
	// path — legitimate only for Enterprise, whose caps
	// are negotiated. Solo / Power Solo / Team must never
	// ship a 0 here (a silent uncapped tier is the exact
	// bug BOOP-260 closes); pricing_test.go pins that.
	DailyReviewLimit int
	// MonthlyReviewLimit is tenants.monthly_review_limit.
	// The enforcement path only implements the daily cap
	// today; the monthly column is surfaced on the billing
	// page (BOOP-285c) and reserved for a future
	// enforcement pass. 0 = not set.
	MonthlyReviewLimit int
	// MultiUser marks the tiers whose dashboard is built
	// for several members (BOOP-284 members page). Solo
	// tiers are single-seat; Team and up get invites.
	MultiUser bool
}

// planLadder is the BOOP-260 tier table. The numbers are
// the ones docs/pricing.md publishes; pricing_test.go
// pins them so a doc change and a code change land in the
// same commit.
var planLadder = map[TenantPlan]PlanSpec{
	PlanSolo: {
		Plan:               PlanSolo,
		DisplayName:        "Solo",
		MonthlyPriceUSD:    15,
		PriorityClass:      "boop-low",
		StorageQuotaGB:     1,
		DailyReviewLimit:   5,
		MonthlyReviewLimit: 0,
		MultiUser:          false,
	},
	PlanPowerSolo: {
		Plan:               PlanPowerSolo,
		DisplayName:        "Power Solo",
		MonthlyPriceUSD:    100,
		PriorityClass:      "boop-medium",
		StorageQuotaGB:     30,
		DailyReviewLimit:   50,
		MonthlyReviewLimit: 0,
		MultiUser:          false,
	},
	PlanTeam: {
		Plan:               PlanTeam,
		DisplayName:        "Team",
		MonthlyPriceUSD:    400,
		PriorityClass:      "boop-medium",
		StorageQuotaGB:     100,
		DailyReviewLimit:   200,
		MonthlyReviewLimit: 0,
		MultiUser:          true,
	},
	PlanEnterprise: {
		Plan:               PlanEnterprise,
		DisplayName:        "Enterprise",
		MonthlyPriceUSD:    0, // custom pricing
		PriorityClass:      "boop-high",
		StorageQuotaGB:     0, // custom quotas; operator-set
		DailyReviewLimit:   0, // negotiated; 0 reads as uncapped
		MonthlyReviewLimit: 0,
		MultiUser:          true,
	},
}

// PlanSpecFor resolves the spec for a plan, falling back to
// Solo for the empty or unknown values a hand-edited row or
// an older seed may carry. The fallback is deliberate: a
// typo'd plan value must degrade to the cheapest tier's
// limits (and the operators notice via the billing page),
// never to an uncapped or high-priority shape.
func PlanSpecFor(plan TenantPlan) PlanSpec {
	if spec, ok := planLadder[plan]; ok {
		return spec
	}
	return planLadder[PlanSolo]
}

// PlanLadder returns every rung in display order (Solo →
// Enterprise). The billing and admin surfaces render the
// ladder from this slice so the UI never hardcodes a tier
// list.
func PlanLadder() []PlanSpec {
	return []PlanSpec{
		planLadder[PlanSolo],
		planLadder[PlanPowerSolo],
		planLadder[PlanTeam],
		planLadder[PlanEnterprise],
	}
}
