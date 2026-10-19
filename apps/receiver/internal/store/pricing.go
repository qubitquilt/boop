package store

// BOOP-26: the pricing ladder as code. The four tiers and
// their per-plan limits live in one table so every writer
// of the tenants table — the BOOP-23 onboarding path, the
// BOOP-12 homelab seed, and the future BOOP-30 config
// API — stamps the same numbers the public pricing page
// (docs/pricing.md) advertises. Before this table the
// onboarding path hardcoded plan=solo / boop-low / 10 GB /
// no cap, and a tenant the operator never tuned ran with
// no daily limit at all (BOOP-21 treats <=0 as uncapped).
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
	// surface (BOOP-42).
	DisplayName string
	// MonthlyPriceUSD is the list price. 0 means custom
	// pricing (Enterprise) — the doc says "contact us",
	// the invoice says whatever the deal says.
	MonthlyPriceUSD int
	// PriorityClass is stamped onto tenants.priority_class
	// and from there onto every review Job
	// (BOOP-20 / BOOP-21). The names must exist in the
	// cluster (apps/k8s/base/priority-class.yaml).
	PriorityClass string
	// StorageQuotaGB is tenants.storage_quota_gb — the PVC
	// size the onboarding controller requests per repo
	// (BOOP-14). 0 means custom (Enterprise): the
	// operator sets the column by hand; nothing in this
	// package may auto-apply a 0 quota to a PVC.
	StorageQuotaGB int
	// DailyReviewLimit is tenants.daily_review_limit, the
	// BOOP-21 cap. 0 means uncapped in the enforcement
	// path — legitimate only for Enterprise, whose caps
	// are negotiated. Solo / Power Solo / Team must never
	// ship a 0 here (a silent uncapped tier is the exact
	// bug BOOP-26 closes); pricing_test.go pins that.
	DailyReviewLimit int
	// MonthlyReviewLimit is tenants.monthly_review_limit.
	// The enforcement path only implements the daily cap
	// today; the monthly column is surfaced on the billing
	// page (BOOP-42) and reserved for a future
	// enforcement pass. 0 = not set.
	MonthlyReviewLimit int
	// MultiUser marks the tiers whose dashboard is built
	// for several members (BOOP-41 members page). Solo
	// tiers are single-seat; Team and up get invites.
	MultiUser bool
	// MaxReviewDepth is the deepest review depth the plan
	// buys (BOOP-329). The depth ladder is the other axis
	// of the pricing story: the plan says how much a review
	// costs, the depth says how deep it goes. A plan buys
	// every depth up to this one.
	MaxReviewDepth ReviewDepth
}

// ReviewDepth is the depth tier one review runs at (BOOP-329).
// The tiers are ordered: a deeper tier buys more review on the
// same change set.
type ReviewDepth string

const (
	// ReviewDepthBase is the shallowest tier: the panel the
	// classifier picks, capped.
	ReviewDepthBase ReviewDepth = "base"
	// ReviewDepthPlus adds review breadth on top of base.
	ReviewDepthPlus ReviewDepth = "plus"
	// ReviewDepthApex is the deepest tier: the full panel and
	// the extra passes.
	ReviewDepthApex ReviewDepth = "apex"
)

// DepthSpec is one rung of the review-depth ladder.
type DepthSpec struct {
	// Depth is the wire value the runner reports.
	Depth ReviewDepth
	// DisplayName is the human tier name for the billing
	// surface.
	DisplayName string
	// Rank orders the ladder: base < plus < apex. A plan buys
	// every depth whose rank is at most its own.
	Rank int
}

// depthLadder is the BOOP-329 depth table. The order is the
// order the billing surface renders.
var depthLadder = []DepthSpec{
	{Depth: ReviewDepthBase, DisplayName: "Base", Rank: 1},
	{Depth: ReviewDepthPlus, DisplayName: "Plus", Rank: 2},
	{Depth: ReviewDepthApex, DisplayName: "Apex", Rank: 3},
}

// DepthLadder returns every rung in display order (Base → Apex).
// The billing and admin surfaces render the ladder from this
// slice so the UI never hardcodes a tier list.
func DepthLadder() []DepthSpec {
	out := make([]DepthSpec, len(depthLadder))
	copy(out, depthLadder)
	return out
}

// DepthSpecFor resolves the spec for a depth. An unknown or empty
// value resolves to the base tier: the shallowest, cheapest review
// is the safe answer for a value nobody recognises.
func DepthSpecFor(depth ReviewDepth) DepthSpec {
	for _, spec := range depthLadder {
		if spec.Depth == depth {
			return spec
		}
	}
	return depthLadder[0]
}

// AllowsDepth reports whether the plan buys the depth. A plan buys
// every depth up to its own.
//
// An unrecognized depth is not allowed by any plan. DepthSpecFor
// resolves an unknown value to base, and comparing that against
// the plan's rank would say "yes" for every plan — which would
// disagree with the stats endpoint, where the same value is a
// 400. The miss is checked before the compare, so the predicate
// means what its name says.
func (s PlanSpec) AllowsDepth(depth ReviewDepth) bool {
	if !isKnownDepth(depth) {
		return false
	}
	return DepthSpecFor(depth).Rank <= DepthSpecFor(s.MaxReviewDepth).Rank
}

// isKnownDepth reports whether the depth is one of the ladder's
// rungs.
func isKnownDepth(depth ReviewDepth) bool {
	for _, spec := range depthLadder {
		if spec.Depth == depth {
			return true
		}
	}
	return false
}

// ReviewDepths returns the depths the plan buys, shallowest first.
func (s PlanSpec) ReviewDepths() []ReviewDepth {
	max := DepthSpecFor(s.MaxReviewDepth).Rank
	out := make([]ReviewDepth, 0, len(depthLadder))
	for _, spec := range depthLadder {
		if spec.Rank <= max {
			out = append(out, spec.Depth)
		}
	}
	return out
}

// planLadder is the BOOP-26 tier table. The numbers are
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
		MaxReviewDepth:     ReviewDepthBase,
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
		MaxReviewDepth:     ReviewDepthPlus,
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
		MaxReviewDepth:     ReviewDepthApex,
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
		MaxReviewDepth:     ReviewDepthApex,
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
