package store

// BOOP-26 / #461: the pricing ladder as code. The four tiers
// and their per-plan settings live in one table so every
// writer of the tenants table — the BOOP-23 onboarding path,
// the BOOP-12 homelab seed, and the BOOP-30 config API —
// stamps the same values the public pricing page
// (docs/pricing.md) advertises. The ladder is flat and
// no-seat: Free (public/OSS), Team, Business, Enterprise.
//
// The money side of the ladder ($/mo, break-even volumes,
// the $0.10 per-review compute cost and the 50% gross-
// margin floor) lives in docs/pricing.md; this file holds
// the receiver side that maps onto the tenants table.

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
	// MonthlyReviewLimit is tenants.monthly_review_limit.
	// The monthly column is surfaced on the billing page
	// (BOOP-42) and has no receiver enforcement. 0 = not set.
	MonthlyReviewLimit int
	// PlatformTokenBudgetUSD is the bundled monthly
	// allowance of platform-token spend, in USD of token
	// cost (#461/#464). Platform-mode runs stop hard at the
	// budget; BYOK runs are not metered against it. 0 on
	// Free means BYOK-only (no platform tokens offered);
	// 0 on Enterprise means per-contract, operator-set —
	// the same custom sentinel as MonthlyPriceUSD.
	PlatformTokenBudgetUSD int
	// MaxReviewDepth is the deepest review depth the plan
	// buys (BOOP-329). The depth ladder is the other axis
	// of the pricing story: the plan says how much a review
	// costs, the depth says how deep it goes. A plan buys
	// every depth up to this one.
	MaxReviewDepth ReviewDepth
	// AutoFixEligible is the #465 tier gate: the review-autofix
	// profile (write token, fixer commits) is a paid-tier
	// property. The per-tenant auto_fix flag still governs
	// within an eligible tier; Free never dispatches autofix.
	AutoFixEligible bool
	// IntelligenceRetentionDays is the #463 retention window
	// for code intelligence: PR summaries, the resolved
	// findings ledger, and stale repo learnings older than
	// this are pruned per tenant. Open findings are never
	// pruned. 0 on Enterprise means per-contract (no ladder
	// prune) — the same custom sentinel as price/storage.
	IntelligenceRetentionDays int
	// MaxConcurrentReviews is how many reviews the plan's
	// tenants may have in flight at once (BOOP-551). It is
	// the third axis of the pricing story: what a review
	// costs, how deep it goes, and how many run at the same
	// time.
	//
	// The free tier is one at a time, which is the behaviour
	// every tenant had while the per-repo Lease serialised
	// a repository's reviews, and the enterprise tier is the
	// most a single cluster serves without one tenant's burst
	// taking the nodes another tenant needs.
	//
	// A tenant's own max_concurrent_reviews overrides this.
	MaxConcurrentReviews int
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

// planLadder is the #461 tier table. The numbers are
// the ones docs/pricing.md publishes; pricing_test.go
// pins them so a doc change and a code change land in the
// same commit.
var planLadder = map[TenantPlan]PlanSpec{
	PlanFree: {
		Plan:                      PlanFree,
		DisplayName:               "Free",
		MonthlyPriceUSD:           0,
		PriorityClass:             "boop-low",
		StorageQuotaGB:            1,
		MonthlyReviewLimit:        0,
		PlatformTokenBudgetUSD:    0, // BYOK-only; no platform tokens (#462)
		IntelligenceRetentionDays: 30,
		AutoFixEligible:           false,
		MaxReviewDepth:            ReviewDepthBase,
		MaxConcurrentReviews:      1,
	},
	PlanTeam: {
		Plan:                      PlanTeam,
		DisplayName:               "Team",
		MonthlyPriceUSD:           100,
		PriorityClass:             "boop-medium",
		StorageQuotaGB:            30,
		MonthlyReviewLimit:        0,
		PlatformTokenBudgetUSD:    50,
		IntelligenceRetentionDays: 90,
		AutoFixEligible:           true,
		MaxReviewDepth:            ReviewDepthPlus,
		MaxConcurrentReviews:      3,
	},
	PlanBusiness: {
		Plan:                      PlanBusiness,
		DisplayName:               "Business",
		MonthlyPriceUSD:           400,
		PriorityClass:             "boop-medium",
		StorageQuotaGB:            100,
		MonthlyReviewLimit:        0,
		PlatformTokenBudgetUSD:    200,
		IntelligenceRetentionDays: 365,
		AutoFixEligible:           true,
		MaxReviewDepth:            ReviewDepthApex,
		MaxConcurrentReviews:      6,
	},
	PlanEnterprise: {
		Plan:               PlanEnterprise,
		DisplayName:        "Enterprise",
		MonthlyPriceUSD:    0, // custom pricing
		PriorityClass:      "boop-high",
		StorageQuotaGB:     0, // custom quotas; operator-set
		MonthlyReviewLimit: 0,
		// 0 = per-contract allowance; operator-set (#461).
		PlatformTokenBudgetUSD: 0,
		AutoFixEligible:        true,
		MaxReviewDepth:         ReviewDepthApex,
		MaxConcurrentReviews:   12,
	},
}

// PlanSpecFor resolves the spec for a plan, falling back to
// Free for the empty or unknown values a hand-edited row or
// an older seed may carry. The fallback is deliberate: a
// typo'd plan value must degrade to the cheapest tier's
// settings (and the operators notice via the billing page),
// never to a high-priority or deep-review shape.
func PlanSpecFor(plan TenantPlan) PlanSpec {
	if spec, ok := planLadder[plan]; ok {
		return spec
	}
	return planLadder[PlanFree]
}

// PlanLadder returns every rung in display order (Free →
// Enterprise). The billing and admin surfaces render the
// ladder from this slice so the UI never hardcodes a tier
// list.
func PlanLadder() []PlanSpec {
	return []PlanSpec{
		planLadder[PlanFree],
		planLadder[PlanTeam],
		planLadder[PlanBusiness],
		planLadder[PlanEnterprise],
	}
}
