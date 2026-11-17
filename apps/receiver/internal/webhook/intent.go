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
// Nothing enqueues yet. The flag is off and the six paths still submit
// the way they do today: what lands is the shape, so that the ingress
// change (BOOP-526) is a routing change rather than a rewrite.

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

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
	// PRNumber is the pull request the review is about.
	PRNumber int `json:"pr_number"`
	// HeadSHA is the head the review reads.
	HeadSHA string `json:"head_sha"`
	// PreviousHeadSHA is the head the prior review read, when this
	// review follows one. Empty when there is none.
	PreviousHeadSHA string `json:"previous_head_sha,omitempty"`
	// BaseRef is the branch the review is against.
	BaseRef string `json:"base_ref"`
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

// JobName is the run id the intent names (BOOP-522).
//
// It is the identity, so the name, the run row's primary key and the
// URL segment in every runner POST are one string.
func (i ReviewIntent) JobName() string {
	return store.BuildJobName(store.JobIdentity{
		TenantID: i.TenantID,
		Facet:    store.FacetOrDefault(i.Profile),
		Owner:    i.Owner,
		Repo:     i.Repo,
		Anchor:   strconv.Itoa(i.PRNumber),
		SHA:      i.HeadSHA,
		Attempt:  i.Attempt,
	})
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
func (h *Handler) resolveReviewNumber(ctx context.Context, tenantID, owner, repo string, prNumber int) (int, error) {
	if h.store == nil {
		// No data layer: there are no runs to count, so the first
		// review of the pull request is the first review.
		return 1, nil
	}
	count, err := h.store.CountRunsForCoordinate(ctx, tenantID, owner, repo, prNumber, reviewFacet)
	if err != nil {
		return 0, fmt.Errorf("count the pull request's runs: %w", err)
	}
	return count + 1, nil
}

// checkReviewGates runs the predicate gates.
//
// The gates answer "should this review run at all?", and they run
// before anything is submitted: a refused review writes no run row and
// creates no Job. Each gate keeps its current answer:
//
//   - pause: a paused tenant is refused with no reset time (an
//     operator resumes it), and an unverifiable pause fails closed
//     as pause_unverified rather than as a pause;
//   - allowed repos: a repository outside the tenant's allow-list is
//     refused, and never offers a Retry-After (time does not fix an
//     out-of-allowlist repository);
//   - monthly budget: a tenant over its monthly cap is rate-limited
//     until the period rolls over;
//   - empty skill set: a resolved set with nothing in it is a 422,
//     because a review without a dispatch menu cannot run.
//
// The empty-skill-set gate needs the tenant's inline configuration,
// and the submit service needs the same documents, so the submit
// service resolves the configuration once and hands it here.
//
// The skip-review-label gate is not here: it is a property of the
// delivery, and the delivery's handler answers it before it asks for
// a review at all.
func (h *Handler) checkReviewGates(ctx context.Context, intent ReviewIntent, labels []string, inline *tenantInline) (submitJobResult, error) {
	res := submitJobResult{}

	// The skip-review label: a pull request that carries it is not
	// reviewed. The webhook's delivery handler answers it before it
	// asks for a review at all, so this arm is the second answer —
	// the same one, for the paths that arrive with the labels.
	if hasLabel(labels, skipReviewLabel) {
		res.Outcome = outcomeRefused
		res.ResetReason = "skip_review_label"
		res.Detail = "the pull request carries the skip-review label"
		return res, nil
	}

	// The pause gate. A paused tenant is refused with no reset time:
	// an operator resumes it, and time does not fix a pause. An
	// unverifiable pause fails closed as pause_unverified rather
	// than as a pause, so the ack never promises a reset the
	// receiver cannot see.
	pause := h.tenantPauseState(ctx, intent.TenantID)
	if pause != pauseClear {
		res.Outcome = outcomeRateLimited
		if pause == pauseSet {
			res.ResetReason = "tenant_paused"
			h.logger.Info("tenant paused", "delivery", intent.DeliveryID, "installation", intent.InstallationID, "tenant", intent.TenantID)
		} else {
			res.ResetReason = "pause_unverified"
			h.logger.Warn("tenant pause unverified; failing closed", "delivery", intent.DeliveryID, "installation", intent.InstallationID, "tenant", intent.TenantID)
		}
		return res, nil
	}

	if intent.TenantID == "" {
		// The legacy path (no tenant) keeps the pre-tenant
		// behaviour: no tenant policy gates. The pause gate above
		// still runs, because an unverifiable pause fails closed
		// whoever it belongs to.
		return res, nil
	}

	reason, detail := h.checkAllowedRepos(ctx, intent.TenantID, intent.Owner, intent.Repo)
	if reason != "" {
		res.Outcome = outcomeRefused
		res.ResetReason = reason
		res.Detail = detail
		h.logger.Info("repo not in tenant allowlist", "delivery", intent.DeliveryID, "tenant", intent.TenantID, "repo", fmt.Sprintf("%s/%s", intent.Owner, intent.Repo))
		return res, nil
	}
	if reason, resetAt := h.checkMonthlyBudget(ctx, intent.TenantID); reason != "" {
		res.Outcome = outcomeRateLimited
		res.ResetReason = reason
		res.ResetAt = resetAt
		h.logger.Info("monthly budget cap hit", "delivery", intent.DeliveryID, "tenant", intent.TenantID, "reason", reason, "reset_at", resetAt.Format(time.RFC3339))
		return res, nil
	}
	if inline != nil && inline.SkillsJSON != "" {
		var resolved struct {
			Skills []json.RawMessage `json:"skills"`
			Quota  int               `json:"quota"`
		}
		if err := json.Unmarshal([]byte(inline.SkillsJSON), &resolved); err == nil && len(resolved.Skills) == 0 {
			return res, errEmptySkillSet
		}
	}
	return res, nil
}
