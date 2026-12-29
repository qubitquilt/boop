package webhook

// The review intent (BOOP-524).
//
// Six paths create a review Job and they did not agree on how: three
// called submitJob and reached submitJobCore, two called submitJobCore
// directly, and one — the re-run path — built its own Job spec and
// never touched submitJobCore at all.
//
// This file is the shape they agree on. The first half resolves an
// intent: the coordinates, the profile, the attempt, the reason, the
// cohort and the retrigger. The second half submits a Job from an
// intent, and it is the only code that calls buildJob and createJob.
//
// The admission policy is not here. Whether a review may run changes
// on its own schedule, and the intent's wire shape does not change
// with it: the gates live in policy.go.
//
// Nothing enqueues yet. The flag is off and the six paths still submit
// the way they do today: what lands is the shape, so that the ingress
// change (BOOP-526) is a routing change rather than a rewrite.

import (
	"context"
	"encoding/json"
	"fmt"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// ReviewIntent is the resolved shape of a review request.
//
// It is what every path produces and what the submit service takes.
// The orchestrator enqueues it (BOOP-525), so the shape is the
// contract between "a path that wants a review" and "the code that
// creates the Job" — and the JSON tags are that contract's wire form.
//
// The fields are the ones a workflow needs to know what it is
// running. A field that is a receiver-side secret is deliberately
// absent: the tenant's BYOK key is resolved by the submit service
// from the intent's tenant, never carried in the intent.
type ReviewIntent struct {
	// TenantID is the tenant the review belongs to.
	TenantID string `json:"tenant_id"`
	// Owner and Repo are the repository's GitHub coordinates.
	Owner string `json:"owner"`
	Repo  string `json:"repo"`
	// PRNumber is the pull request the review is about. It stays
	// on the run row as an attribute (BOOP-559); it is no longer
	// the only kind of subject a run can name.
	PRNumber int `json:"pr_number"`
	// AnchorType and AnchorRef name the subject the run is about
	// (BOOP-559). The store owns the closed list of types. A PR
	// review carries "pr" and the PR number; a future ticket or
	// branch run carries its own kind. Both ride the identity's
	// hash, so two anchors on one SHA are two runs.
	AnchorType string `json:"anchor_type"`
	AnchorRef  string `json:"anchor_ref"`
	// HeadSHA is the head the review reads.
	HeadSHA string `json:"head_sha"`
	// PreviousHeadSHA is the head the prior review read, when this
	// review follows one. Empty when there is none.
	PreviousHeadSHA string `json:"previous_head_sha,omitempty"`
	// BaseRef is the branch the review is against.
	BaseRef string `json:"base_ref"`
	// PRTitle and PRBody carry the pull request's title and description
	// from the webhook payload or GitHub fetch, capped before reaching
	// the Job spec (#1362). Empty when unavailable.
	PRTitle string `json:"pr_title,omitempty"`
	PRBody  string `json:"pr_body,omitempty"`
	// StackPlanJSON carries the capped BOOP_STACK_PLAN_JSON stamp for
	// stacked PRs (#1364). Empty for default-branch or non-stack PRs.
	StackPlanJSON string `json:"stack_plan_json,omitempty"`
	// StackVectorJSON carries the canonical BOOP_STACK_VECTOR_JSON stamp
	// (ordered ancestor head SHAs + root base SHA) for stacked PRs (#1367).
	StackVectorJSON string `json:"stack_vector_json,omitempty"`
	// StackAncestorDeltaJSON carries the moved ancestor's before->after
	// SHA delta when a descendant review is re-enqueued after an ancestor
	// synchronize (#1367).
	StackAncestorDeltaJSON string `json:"stack_ancestor_delta_json,omitempty"`
	// CodingPlanItemJSON carries the durable plan item a coding run
	// implements (BOOP-574, #1084), stamped verbatim as
	// BOOP_CODING_PLAN_ITEM_JSON. Empty for every other profile; the
	// dispatch executor builds it from the plan item the dispatch
	// payload names.
	CodingPlanItemJSON string `json:"coding_plan_item_json,omitempty"`
	// ForemanSliceJSON carries one coding-foreman stage slice's
	// inputs (BOOP-574, #1084), stamped verbatim as
	// BOOP_FOREMAN_SLICE_JSON. Empty for every other profile; the
	// receiver-side foreman workflow builds it per slice.
	ForemanSliceJSON string `json:"foreman_slice_json,omitempty"`
	// LearningContextJSON carries the head commit's learning
	// context (BOOP-575, #1085): linked pull requests and tickets,
	// tenant themes, linked goals with criteria, and linked runs'
	// verdicts, built from store rows by the dispatch executor and
	// stamped verbatim as BOOP_LEARNING_CONTEXT_JSON. Empty for
	// every other profile.
	LearningContextJSON string `json:"learning_context_json,omitempty"`
	// Profile is the runner profile's name (BOOP-538). It is also
	// the facet the run identity hashes (BOOP-522), so one axis says
	// both what runs and what the run is called.
	Profile string `json:"profile"`
	// Attempt is the run's attempt number (BOOP-522): 0 for the
	// first run of a head SHA, and the next number for a re-review.
	Attempt int `json:"attempt"`
	// ReviewNumber is the review's number on the pull request: the
	// first review of a pull request is 1.
	ReviewNumber int `json:"review_number"`
	// Reason is why the review was requested.
	Reason string `json:"reason"`
	// DeliveryID is the GitHub delivery the review came from. Empty
	// for a request that did not come from a delivery.
	DeliveryID string `json:"delivery_id,omitempty"`
	// CohortUserID is the GitHub user id the feature flags bucket
	// the run by (BOOP-44 D1). It is the user who triggered the
	// review for a delivery, and the user who triggered the original
	// review for a re-run: a re-run re-runs the same review, so it
	// belongs in the same rollout bucket.
	CohortUserID int64 `json:"cohort_user_id,omitempty"`
	// TriggeredBy is the GitHub login the runner attributes the
	// review to (QUB-99). Empty when the path has no user.
	TriggeredBy string `json:"triggered_by,omitempty"`
	// RetriggerScope and RetriggerStage are the retrigger's
	// coordinates (BOOP-368/369). The receiver does not know the
	// runner's stage vocabulary, so it passes the names through
	// untouched. Empty means "resume": the runner continues from
	// where the prior run stopped.
	RetriggerScope string `json:"retrigger_scope,omitempty"`
	RetriggerStage string `json:"retrigger_stage,omitempty"`
	// InstallationID is the GitHub App installation the delivery
	// came from.
	InstallationID int64 `json:"installation_id"`
	// StatusCommentID and ReactionCommentID are the GitHub comments
	// the runner updates and reacts on. Empty for a path that has
	// no comment to update.
	StatusCommentID   int64 `json:"status_comment_id,omitempty"`
	ReactionCommentID int64 `json:"reaction_comment_id,omitempty"`
	// ExplicitRerun marks a deliberate re-review: the on-demand
	// POST and the @BoopPr review comment. Only a deliberate
	// re-review takes the next attempt when the prior run is
	// terminal; an event-driven delivery is not a re-review request,
	// and renaming it would turn a redelivery into a paid second
	// review (PR #979 B1).
	ExplicitRerun bool `json:"explicit_rerun,omitempty"`
	// ParentRunID is the run this one continues. It is stamped on
	// the run row's parent_run_id, so the lineage chain stays
	// readable, and it rides the Job (BOOP-368).
	ParentRunID string `json:"parent_run_id,omitempty"`
	// LeaseName is the per-repo serialisation Lease to acquire
	// (BOOP-16). Empty means no Lease: the re-run path takes none,
	// because a re-run is operator-initiated and may legitimately
	// run while the review it re-runs is still going.
	LeaseName string `json:"lease_name,omitempty"`
	// Isolated marks the BOOP-551 mode. See repo_mode.go.
	Isolated bool `json:"isolated,omitempty"`
	// StorageQuotaGB is the tenant's storage quota. It sizes the
	// private work volume in the isolated mode.
	StorageQuotaGB int `json:"storage_quota_gb,omitempty"`
	// PVCName and PVCSubPath are the tenant's work volume
	// (BOOP-15). Empty means the legacy EmptyDir work volume.
	PVCName    string `json:"pvc_name,omitempty"`
	PVCSubPath string `json:"pvc_sub_path,omitempty"`
	// PriorityClass is the tenant's tier class (BOOP-20). Empty
	// means the cluster's default.
	PriorityClass string `json:"priority_class,omitempty"`
	// ReviewMaxDepth is the deepest review the tenant's plan buys
	// (BOOP-329). Empty means the base tier, the tight end.
	ReviewMaxDepth string `json:"review_max_depth,omitempty"`
	// ModelRoutingJSON is the diff-size routing table (BOOP-309).
	// Empty means no routing: the run keeps its configured model.
	ModelRoutingJSON string `json:"model_routing_json,omitempty"`
	// RuntimeClass and NodeSelector are the runner's isolation
	// (BOOP-566/567). Both empty means the pod runs under the
	// cluster's default runtime, on any node.
	RuntimeClass string            `json:"runtime_class,omitempty"`
	NodeSelector map[string]string `json:"node_selector,omitempty"`
	// LineageRerun marks a re-run of a prior run (the dashboard
	// and the CLI's re-run). Its run row is a lineage row: it links
	// the prior run and marks the prior superseded, and a name
	// collision is an error the caller retries rather than a
	// duplicate to absorb.
	LineageRerun bool `json:"lineage_rerun,omitempty"`
}

// anchor returns the intent's anchor, defaulting the PR shape for
// callers that predate BOOP-559. Every path that names a run uses
// this one helper, so the Job name and the run row's anchor columns
// cannot disagree.
func (i ReviewIntent) anchor() (string, string) {
	return store.NormalizeAnchor(i.AnchorType, i.AnchorRef, i.PRNumber)
}

// JobName is the run id the intent names (BOOP-522).
//
// It is the identity, so the name, the run row's primary key and the
// URL segment in every runner POST are one string.
func (i ReviewIntent) JobName() string {
	anchorType, anchorRef := i.anchor()
	return store.BuildJobName(store.JobIdentity{
		TenantID:   i.TenantID,
		Facet:      store.FacetOrDefault(i.Profile),
		Owner:      i.Owner,
		Repo:       i.Repo,
		AnchorType: anchorType,
		AnchorRef:  anchorRef,
		SHA:        i.HeadSHA,
		Attempt:    i.Attempt,
	})
}

// ReviewWorkflowID is the deterministic DBOS workflow id for a run id.
//
// It is the one derivation: the enqueue path (ReviewIntent.WorkflowID)
// and the cancel path both use it, so the workflow a run starts is the
// workflow a cancel addresses.
func ReviewWorkflowID(runID string) string {
	return "review:" + runID
}

// WorkflowID is the deterministic DBOS workflow id for this intent
// (BOOP-526). It is stored on runs.workflow_id at enqueue time so the
// terminal completion bridge (#1037) addresses the workflow by the
// stored column rather than reconstructing it.
func (i ReviewIntent) WorkflowID() string {
	return ReviewWorkflowID(i.JobName())
}

// MarshalJSON is the intent's wire form. It exists so the shape is
// pinned: the orchestrator enqueues the intent (BOOP-525), and a
// field that cannot be serialized is a field the workflow cannot
// read.
func (i ReviewIntent) MarshalJSON() ([]byte, error) {
	type alias ReviewIntent
	return json.Marshal(alias(i))
}

// resolveReviewNumber resolves a pull request's review number.
//
// It is the attempt dimension of the pull request: the first review of
// a pull request is 1, the second is 2. It is resolved from the
// coordinate — the tenant's, the repository's and the pull request's
// runs — so every path answers the same question the same way, and
// the answer is the number of runs that already exist for that pull
// request plus one.
//
// The number used to come from GitHub's count of the bot's prior
// comments, which three paths computed three ways and the re-run path
// did not compute at all. The two answers agree in the normal case
// (one comment per run) and the store's is the honest one: it counts
// the runs, including the ones that never got to comment.
//
// Without the data layer there are no runs to count, so the count
// comes from the pull request's own comments: the source the receiver
// used before the coordinate count existed. A store-disabled install
// keeps numbering its reviews the way it did, instead of answering 1
// for every review of a pull request that already has reviews on it.
//
// facet names the run's profile, so the count is the coordinate's
// runs under the profile this run executes — the same facet the run
// identity hashes.
func (h *Handler) resolveReviewNumber(ctx context.Context, client ghIssueClientAPI, tenantID, owner, repo string, prNumber int, facet string) (int, error) {
	if h.store == nil {
		if client == nil {
			// No GitHub client and no store: the count cannot be
			// read at all. The number is the first one, and the
			// limitation is logged rather than hidden.
			h.logger.Warn("no review-number source; the review is numbered 1",
				"owner", owner, "repo", repo, "pr", prNumber)
			return 1, nil
		}
		count, _, err := client.CountPriorReviews(ctx, owner, repo, prNumber, boopgithub.NoHeadSHAFilter)
		if err != nil {
			// The count is unknown, not zero. The number falls back
			// to 1 and the failure is logged, exactly as the
			// delivery paths have always done when GitHub could not
			// answer.
			h.logger.Warn("count prior reviews without the store", "owner", owner, "repo", repo, "pr", prNumber, "err", err)
			return 1, nil
		}
		return count + 1, nil
	}
	count, err := h.store.CountRunsForCoordinate(ctx, tenantID, owner, repo, prNumber, facet)
	if err != nil {
		return 0, fmt.Errorf("count the pull request's runs: %w", err)
	}
	return count + 1, nil
}
