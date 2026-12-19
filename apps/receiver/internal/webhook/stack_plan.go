package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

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
	StackPlanReasonDepthCapExceeded          StackPlanReason = "depth_cap_exceeded"
	StackPlanReasonUntrustedBottomAuthor     StackPlanReason = "untrusted_bottom_author"
	StackPlanReasonListFailed                StackPlanReason = "list_open_prs_failed"
	StackPlanReasonDefaultBranchLookupFailed StackPlanReason = "default_branch_lookup_failed"
)

// flagStackPlan is the feature-flag wire key gating stack-plan
// resolution and prompt rendering (#1364). Matches FLAG_STACK_PLAN in
// apps/runner/src/lib/flags.ts (generated into flagkeys_gen.go).
const flagStackPlan = "stack_plan"

const (
	// #1364: UTF-8 byte caps for the bottom PR's title and body inside
	// BOOP_STACK_PLAN_JSON, and for the serialized JSON stamp itself.
	maxStackPlanBottomTitleBytes = 512
	maxStackPlanBottomBodyBytes  = 4096
	maxStackPlanJSONBytes        = 8192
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
	BaseSHA           string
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

// StackPlanBottom is the wire projection of the bottom pull request's
// declared intent carried inside BOOP_STACK_PLAN_JSON (#1364).
type StackPlanBottom struct {
	Number int    `json:"number"`
	Title  string `json:"title"`
	Body   string `json:"body"`
}

// StackPlanPayload is the serialized JSON shape of BOOP_STACK_PLAN_JSON.
type StackPlanPayload struct {
	Status StackPlanStatus  `json:"status"`
	Reason StackPlanReason  `json:"reason,omitempty"`
	Rungs  []StackRung      `json:"rungs,omitempty"`
	Bottom *StackPlanBottom `json:"bottom,omitempty"`
}

// marshalStackPlan serializes a resolved or unresolved StackPlan into
// the capped JSON stamp for BOOP_STACK_PLAN_JSON. StackPlanNotAStack
// returns "" so default-branch and non-stack PRs carry no env var.
func marshalStackPlan(plan StackPlan) string {
	switch plan.Status {
	case StackPlanNotAStack:
		return ""
	case StackPlanUnresolved:
		reason := plan.Reason
		if reason == "" {
			reason = StackPlanReasonBrokenChain
		}
		b, err := json.Marshal(StackPlanPayload{
			Status: StackPlanUnresolved,
			Reason: reason,
		})
		if err != nil {
			return ""
		}
		return string(b)
	case StackPlanResolved:
		rungs := make([]StackRung, len(plan.Rungs))
		for i, r := range plan.Rungs {
			rungs[i] = StackRung{
				Number:  r.Number,
				HeadRef: capUTF8Bytes(r.HeadRef, 255),
				HeadSHA: capUTF8Bytes(r.HeadSHA, 64),
				BaseRef: capUTF8Bytes(r.BaseRef, 255),
			}
		}
		var bottom *StackPlanBottom
		if plan.Bottom != nil {
			bottom = &StackPlanBottom{
				Number: plan.Bottom.Number,
				Title:  capUTF8Bytes(plan.Bottom.Title, maxStackPlanBottomTitleBytes),
				Body:   capUTF8Bytes(plan.Bottom.Body, maxStackPlanBottomBodyBytes),
			}
		}
		payload := StackPlanPayload{
			Status: StackPlanResolved,
			Rungs:  rungs,
			Bottom: bottom,
		}
		return marshalCappedStackPlanPayload(payload, maxStackPlanJSONBytes)
	default:
		return ""
	}
}

// marshalCappedStackPlanPayload marshals payload to JSON within
// maxBytes, shrinking bottom.Body (then bottom.Title) at UTF-8 rune
// boundaries if JSON escaping pushes the encoded stamp over the cap.
func marshalCappedStackPlanPayload(payload StackPlanPayload, maxBytes int) string {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return ""
	}
	if len(encoded) <= maxBytes || payload.Bottom == nil {
		return string(encoded)
	}

	shrinkField := func(orig string, set func(string)) []byte {
		lo, hi := 0, len(orig)
		var best []byte
		for lo <= hi {
			mid := lo + (hi-lo)/2
			set(capUTF8Bytes(orig, mid))
			cand, merr := json.Marshal(payload)
			if merr != nil {
				return best
			}
			if len(cand) <= maxBytes {
				best = cand
				lo = mid + 1
			} else {
				hi = mid - 1
			}
		}
		return best
	}

	if fitted := shrinkField(payload.Bottom.Body, func(s string) { payload.Bottom.Body = s }); len(fitted) > 0 {
		return string(fitted)
	}
	payload.Bottom.Body = ""
	if fitted := shrinkField(payload.Bottom.Title, func(s string) { payload.Bottom.Title = s }); len(fitted) > 0 {
		return string(fitted)
	}
	payload.Bottom.Title = ""
	if final, err := json.Marshal(payload); err == nil {
		return string(final)
	}
	return ""
}

// openPRLister is the minimal GitHub client surface stack-plan
// resolution consumes. *boopgithub.Client satisfies it directly.
type openPRLister interface {
	ListOpenPullRequests(ctx context.Context, owner, repo string) ([]boopgithub.OpenPullRequest, error)
}

// resolveStackPlanArgs carries the named inputs for
// resolveStackPlanJSON so adjacent string parameters cannot be
// silently transposed.
type resolveStackPlanArgs struct {
	TenantID       string
	Owner          string
	Repo           string
	DefaultBranch  string
	BaseRef        string
	ReviewedAuthor string
}

// buildStackVector constructs the deterministic StackVector (#1367)
// from a resolved StackPlan. Non-stack and unresolved plans yield an
// empty StackVector.
func buildStackVector(plan StackPlan) store.StackVector {
	if plan.Status != StackPlanResolved || len(plan.Rungs) == 0 {
		return store.StackVector{}
	}
	rungs := make([]store.StackVectorRung, len(plan.Rungs))
	for i, r := range plan.Rungs {
		rungs[i] = store.StackVectorRung{
			Number:  r.Number,
			HeadSHA: capUTF8Bytes(r.HeadSHA, 64),
			HeadRef: capUTF8Bytes(r.HeadRef, 255),
			BaseRef: capUTF8Bytes(r.BaseRef, 255),
		}
	}
	var rootBaseSHA string
	if plan.Bottom != nil {
		rootBaseSHA = capUTF8Bytes(plan.Bottom.BaseSHA, 64)
	}
	return store.StackVector{
		RootBaseRef: capUTF8Bytes(plan.Rungs[0].BaseRef, 255),
		RootBaseSHA: rootBaseSHA,
		Rungs:       rungs,
	}
}

// resolveStackPlanJSON resolves a PR's ancestor stack chain and
// serializes the capped BOOP_STACK_PLAN_JSON stamp. Returns "" when
// the PR targets the default branch (skipping the GitHub list call)
// or when baseRef has no open PR (not a stack).
func (h *Handler) resolveStackPlanJSON(
	ctx context.Context,
	client openPRLister,
	args resolveStackPlanArgs,
) string {
	planJSON, _ := h.resolveStackPlanAndVector(ctx, client, args)
	return planJSON
}

// resolveStackPlanAndVector resolves a PR's ancestor stack chain and
// returns both the capped BOOP_STACK_PLAN_JSON stamp and the canonical
// BOOP_STACK_VECTOR_JSON stamp (#1364, #1367). Both are "" for
// default-branch and non-stack PRs; unresolved plans carry no vector.
func (h *Handler) resolveStackPlanAndVector(
	ctx context.Context,
	client openPRLister,
	args resolveStackPlanArgs,
) (string, string) {
	if args.BaseRef == "" {
		return "", ""
	}
	defaultBranch := args.DefaultBranch
	// tenantRepoRead() wraps a concrete nil *store.Store in a non-nil
	// interface value when both tenantRepoReads and store are unset, so
	// check the underlying fields before calling GetTenantRepo.
	if defaultBranch == "" && args.TenantID != "" && (h.tenantRepoReads != nil || h.store != nil) {
		tr, err := h.tenantRepoRead().GetTenantRepo(ctx, args.TenantID, args.Owner, args.Repo)
		if err != nil {
			if !errors.Is(err, store.ErrUnknownTenantRepo) {
				if h.logger != nil {
					h.logger.Warn("lookup tenant repo default branch for stack plan",
						"tenant", args.TenantID, "repo", args.Owner+"/"+args.Repo, "err", err)
				}
				return marshalStackPlan(StackPlan{
					Status: StackPlanUnresolved,
					Reason: StackPlanReasonDefaultBranchLookupFailed,
				}), ""
			}
		} else if tr.DefaultBranch != "" {
			defaultBranch = tr.DefaultBranch
		}
	}
	if defaultBranch == "" {
		return marshalStackPlan(StackPlan{
			Status: StackPlanUnresolved,
			Reason: StackPlanReasonMissingDefaultBranch,
		}), ""
	}
	if args.BaseRef == defaultBranch {
		return "", ""
	}
	if client == nil {
		return marshalStackPlan(StackPlan{
			Status: StackPlanUnresolved,
			Reason: StackPlanReasonListFailed,
		}), ""
	}
	openPRs, err := client.ListOpenPullRequests(ctx, args.Owner, args.Repo)
	if err != nil {
		if h.logger != nil {
			h.logger.Warn("list open pull requests for stack plan",
				"repo", args.Owner+"/"+args.Repo, "base_ref", args.BaseRef, "err", err)
		}
		return marshalStackPlan(StackPlan{
			Status: StackPlanUnresolved,
			Reason: StackPlanReasonListFailed,
		}), ""
	}
	stackPRs := make([]StackPR, len(openPRs))
	for i, pr := range openPRs {
		stackPRs[i] = StackPR{
			Number:            pr.Number,
			State:             pr.State,
			HeadRef:           pr.HeadRef,
			HeadSHA:           pr.HeadSHA,
			HeadRepoFullName:  pr.HeadRepoFullName,
			BaseRef:           pr.BaseRef,
			BaseSHA:           pr.BaseSHA,
			AuthorLogin:       pr.AuthorLogin,
			AuthorAssociation: pr.AuthorAssociation,
			Title:             pr.Title,
			Body:              pr.Body,
		}
	}
	repoFullName := ""
	if args.Owner != "" && args.Repo != "" {
		repoFullName = args.Owner + "/" + args.Repo
	}
	plan := resolveStackPlan(repoFullName, defaultBranch, args.BaseRef, args.ReviewedAuthor, stackPRs)
	return marshalStackPlan(plan), buildStackVector(plan).CanonicalJSON()
}
