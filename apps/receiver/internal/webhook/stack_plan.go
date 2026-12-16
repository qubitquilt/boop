package webhook

import "strings"

// StackPlanStatus classifies the result of resolving a pull request's
// ancestor stack chain from its base branch (#1361).
type StackPlanStatus string

const (
	// StackPlanNotAStack means the PR is not stacked on another open PR
	// (its base is the repository's default branch, or its base branch
	// has no open pull request of its own, such as a release or
	// integration branch).
	StackPlanNotAStack StackPlanStatus = "not_a_stack"

	// StackPlanResolved means the walk reached a bottom PR targeting
	// the default branch within the depth cap and passed the bottom-PR
	// admission gate.
	StackPlanResolved StackPlanStatus = "resolved"

	// StackPlanUnresolved means a stack walk could not be completed or
	// admitted safely. Reason names the cause; Rungs and Bottom are
	// empty so no partial or untrusted plan reaches a review Job.
	StackPlanUnresolved StackPlanStatus = "unresolved"
)

// StackPlanReason names why a stack plan resolution returned
// StackPlanUnresolved.
type StackPlanReason string

const (
	StackPlanReasonNone                  StackPlanReason = ""
	StackPlanReasonMissingDefaultBranch  StackPlanReason = "missing_default_branch"
	StackPlanReasonMissingRepoFullName   StackPlanReason = "missing_repo_full_name"
	StackPlanReasonAmbiguousHead         StackPlanReason = "ambiguous_head"
	StackPlanReasonForkHead              StackPlanReason = "fork_head"
	StackPlanReasonBrokenChain           StackPlanReason = "broken_chain"
	StackPlanReasonCycleDetected         StackPlanReason = "cycle_detected"
	StackPlanReasonDepthCapExceeded      StackPlanReason = "depth_cap_exceeded"
	StackPlanReasonUntrustedBottomAuthor StackPlanReason = "untrusted_bottom_author"
)

// maxStackDepth bounds the number of ancestor rungs above the default
// branch. A six-rung chain exceeds this cap and yields no plan.
const maxStackDepth = 5

// StackPR is the minimal pull-request projection resolveStackPlan reads
// when walking open pull requests in a repository.
type StackPR struct {
	Number            int
	State             string // "" or "open" treated as open; other states ignored
	HeadRef           string
	HeadSHA           string
	HeadRepoFullName  string // head.repo.full_name; empty for a deleted fork
	BaseRef           string
	AuthorLogin       string
	AuthorAssociation string // "OWNER" | "MEMBER" | "CONTRIBUTOR" | "NONE" | ...
	Title             string
	Body              string
}

// StackRung is one ancestor pull request in a resolved stack chain,
// ordered bottom-to-top (Rungs[0] targets the repo's default branch).
type StackRung struct {
	Number  int    `json:"number"`
	HeadRef string `json:"head_ref"`
	HeadSHA string `json:"head_sha"`
	BaseRef string `json:"base_ref"`
}

// StackPlan is the outcome of resolveStackPlan. When Status is
// StackPlanResolved, Rungs is ordered bottom-to-top and Bottom points
// to the bottom pull request (whose BaseRef is the default branch).
// For StackPlanNotAStack and StackPlanUnresolved, Rungs and Bottom are
// nil.
type StackPlan struct {
	Status StackPlanStatus `json:"status"`
	Reason StackPlanReason `json:"reason,omitempty"`
	Rungs  []StackRung     `json:"rungs,omitempty"`
	Bottom *StackPR        `json:"-"`
}

// resolveStackPlan walks upward from a pull request's baseRef through
// open pull requests in repoFullName until a rung's BaseRef equals
// defaultBranch.
//
// The discriminator is open-PR linkage, not baseRef != defaultBranch:
// if baseRef has no open pull request on that head branch (e.g. a
// release, develop, or long-lived topic branch), the walk stops at the
// first hop and returns StackPlanNotAStack.
//
// Any ambiguity, fork head, cycle, mid-chain break, depth-cap overflow,
// or untrusted bottom-PR author fails closed with StackPlanUnresolved
// and an explicit Reason.
func resolveStackPlan(repoFullName, defaultBranch, baseRef, reviewedAuthor string, prs []StackPR) StackPlan {
	if baseRef == "" {
		return StackPlan{Status: StackPlanNotAStack}
	}
	if defaultBranch == "" {
		return StackPlan{
			Status: StackPlanUnresolved,
			Reason: StackPlanReasonMissingDefaultBranch,
		}
	}
	if baseRef == defaultBranch {
		return StackPlan{Status: StackPlanNotAStack}
	}

	byHead := make(map[string][]StackPR, len(prs))
	for _, pr := range prs {
		if pr.State != "" && !strings.EqualFold(pr.State, "open") {
			continue
		}
		if pr.HeadRef == "" {
			continue
		}
		byHead[pr.HeadRef] = append(byHead[pr.HeadRef], pr)
	}

	visited := make(map[string]bool)
	var chain []StackPR
	cur := baseRef

	for {
		if visited[cur] {
			return StackPlan{
				Status: StackPlanUnresolved,
				Reason: StackPlanReasonCycleDetected,
			}
		}
		visited[cur] = true

		matches := byHead[cur]
		if len(matches) == 0 {
			if len(chain) == 0 {
				return StackPlan{Status: StackPlanNotAStack}
			}
			return StackPlan{
				Status: StackPlanUnresolved,
				Reason: StackPlanReasonBrokenChain,
			}
		}
		if len(matches) > 1 {
			return StackPlan{
				Status: StackPlanUnresolved,
				Reason: StackPlanReasonAmbiguousHead,
			}
		}

		rung := matches[0]
		if reason := validateStackRung(repoFullName, rung, len(chain)); reason != StackPlanReasonNone {
			return StackPlan{
				Status: StackPlanUnresolved,
				Reason: reason,
			}
		}

		chain = append(chain, rung)
		if rung.BaseRef == defaultBranch {
			break
		}
		cur = rung.BaseRef
	}

	bottom := chain[len(chain)-1]
	if !admitStackBottom(reviewedAuthor, bottom) {
		return StackPlan{
			Status: StackPlanUnresolved,
			Reason: StackPlanReasonUntrustedBottomAuthor,
		}
	}

	rungs := make([]StackRung, len(chain))
	for i := range chain {
		src := chain[len(chain)-1-i]
		rungs[i] = StackRung{
			Number:  src.Number,
			HeadRef: src.HeadRef,
			HeadSHA: src.HeadSHA,
			BaseRef: src.BaseRef,
		}
	}

	bottomCopy := bottom
	return StackPlan{
		Status: StackPlanResolved,
		Rungs:  rungs,
		Bottom: &bottomCopy,
	}
}

// validateStackRung validates a single matched rung in explicit
// precedence order: repo full name presence, same-repo (non-fork) head,
// depth cap, and non-empty base ref.
func validateStackRung(repoFullName string, rung StackPR, chainLen int) StackPlanReason {
	if repoFullName == "" {
		return StackPlanReasonMissingRepoFullName
	}
	if rung.HeadRepoFullName == "" || !strings.EqualFold(rung.HeadRepoFullName, repoFullName) {
		return StackPlanReasonForkHead
	}
	if chainLen >= maxStackDepth {
		return StackPlanReasonDepthCapExceeded
	}
	if rung.BaseRef == "" {
		return StackPlanReasonBrokenChain
	}
	return StackPlanReasonNone
}

// admitStackBottom checks whether the bottom PR's declared intent may
// be admitted into a review of a PR authored by reviewedAuthor. The
// bottom PR must be authored by the same login or carry an OWNER or
// MEMBER author_association.
func admitStackBottom(reviewedAuthor string, bottom StackPR) bool {
	if reviewedAuthor != "" && strings.EqualFold(bottom.AuthorLogin, reviewedAuthor) {
		return true
	}
	switch strings.ToUpper(strings.TrimSpace(bottom.AuthorAssociation)) {
	case "OWNER", "MEMBER":
		return true
	default:
		return false
	}
}
