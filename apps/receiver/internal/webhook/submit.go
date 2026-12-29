package webhook

// The submit service (BOOP-524).
//
// The first half resolves an intent; the second half submits a Job
// from an intent. The second half is the only code that calls
// buildJob and createJob, so every path that wants a review goes
// through one shape and one ordering.
//
// Nothing enqueues yet. The flag is off and the six paths still submit
// the way they do today: what lands is the shape, so that the ingress
// change (BOOP-526) is a routing change rather than a rewrite.

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// resolvedIntent is what a resolver returns: the intent, and the
// tenant's inline configuration the submit service needs beside it.
//
// The configuration travels with the intent so it is resolved once:
// the empty-skill-set gate reads it and the Job spec carries it.
type resolvedIntent struct {
	// Intent is the resolved intent.
	Intent ReviewIntent
	// Inline is the tenant's inline configuration (the persona, the
	// skills, the models, the pod spec). Nil when the tenant has no
	// row or the data layer is disabled.
	Inline *tenantInline
	// Flags is the run's resolved feature-flag set (BOOP-44 D1),
	// resolved once at intent construction so the env stamp and the
	// auto_fix routing answer from one read. Nil on the paths that
	// do not resolve one (a lineage re-run carries none — the submit
	// service resolves fresh, matching how the env stamp behaves).
	Flags map[string]bool
}

// issueClient returns the GitHub client for an installation, or nil
// when the handler has no GitHub client wired.
//
// It is the source the review number falls back to when the data
// layer is disabled: the pull request's own comments.
func (h *Handler) issueClient(installationID int64) ghIssueClientAPI {
	if h.ghClient == nil {
		return nil
	}
	return h.ghClient.ClientFor(installationID)
}

// resolveIntentFromDelivery resolves the intent for a delivery.
//
// The delivery paths — the pull_request webhook, the issue comment,
// the coalesced push — share one shape: a set of coordinates and the
// reason the review was requested. The on-demand request and the
// re-run have their own resolvers, because each of them knows
// something the delivery does not.
//
// The resolution runs the tenant resolution, the predicate gates and
// the attempt decision, in that order. The order is the behaviour:
// a paused tenant never reaches the attempt lookup, and a delivery
// whose tenant cannot be resolved is refused before anything is
// counted.
func (h *Handler) resolveIntentFromDelivery(ctx context.Context, args submitJobArgs) (resolvedIntent, submitJobResult, error) {
	res := submitJobResult{}

	// BOOP-20 + BOOP-21: tenant resolution happens once
	// at the top of submitJob so the priority class,
	// the run row's tenant_id, and the pause gate see
	// the same data. Empty (legacy single-tenant path)
	// keeps the pre-tenant behaviour intact: no per-tenant
	// PriorityClass, no tenant_id on the run row, and no
	// tenant gate to enforce.
	tenantFacts, resolveErr := h.resolveTenantForJob(ctx, args.installationID)
	tenantID, priorityClass, reviewMaxDepth, storageQuotaGB :=
		tenantFacts.ID, tenantFacts.PriorityClass, tenantFacts.ReviewMaxDepth, tenantFacts.StorageQuotaGB

	// BOOP-112: a delivery whose installation.id resolves to no
	// tenant row is refused, not run unattributed. The old ("",
	// "") fall-through compounded three problems — tenant policy
	// never engaged, the Job ran on the platform OpenRouter key,
	// and UpsertRun wrote tenant_id = "" — all
	// one root cause: the receiver cannot attribute the work,
	// so it must not do the work. Same class as the
	// tenant_mismatch refusal below.
	//
	// The refusal only fires when the delivery itself carries
	// no verified tenant (the legacy path). On the per-tenant
	// slug path the delivery verified for a real tenant and the
	// reconciliation below attributes it there — a verified
	// delivery is never dropped.
	if errors.Is(resolveErr, store.ErrUnknownTenant) && args.verifiedTenantID == "" {
		res.Outcome = outcomeRefused
		res.ResetReason = "no_tenant"
		res.Detail = fmt.Sprintf("installation %d resolves to no tenant row; refusing unattributed review", args.installationID)
		h.logger.Warn("no tenant for installation",
			"delivery", args.delivery,
			"installation", args.installationID)
		return resolvedIntent{}, res, nil
	}

	// 2026-09-17 review F1/F2: the HMAC-verified tenant is the
	// authoritative attribution identity. The installation id
	// was parsed from the body (or the proxy-injectable
	// X-GitHub-Installation-ID header) before any crypto, so
	// the per-tenant path must never let it override the slug
	// tenant the signature actually bound to. Two reconciliations:
	//
	//   - mismatch: the installation resolves to a DIFFERENT
	//     tenant row. A delivery signed with tenant A's secret
	//     but carrying tenant B's installation.id would
	//     otherwise land the run row, PriorityClass, and
	//     usage counters on B. Refuse (outcomeRefused →
	//     acked / 414) and attribute nothing.
	//   - unresolved: the installation resolves to no tenant
	//     row (legacy install, or a transient store error
	//     logged inside resolveTenantForJob) while the HMAC
	//     verified against a real tenant. Attribute to the
	//     verified tenant so the run row, the prs
	//     stamps, and the usage counters all follow the
	//     slug the delivery arrived on.
	//
	// The legacy path passes verifiedTenantID="" (or the
	// installation-resolved tenant itself), so both branches
	// are no-ops there and the pre-tenant behaviour holds.
	if args.verifiedTenantID != "" && tenantID != args.verifiedTenantID {
		if tenantID != "" {
			res.Outcome = outcomeRefused
			res.ResetReason = "tenant_mismatch"
			res.Detail = fmt.Sprintf("installation %d resolves to tenant %q but the delivery verified for tenant %q", args.installationID, tenantID, args.verifiedTenantID)
			h.logger.Warn("tenant mismatch",
				"delivery", args.delivery,
				"installation", args.installationID,
				"verified_tenant", args.verifiedTenantID,
				"resolved_tenant", tenantID)
			return resolvedIntent{}, res, nil
		}
		// The installation did not resolve to a tenant, but the
		// delivery verified for one. The run belongs to the verified
		// tenant, and the receiver cannot do the work without
		// attributing it: an unattributed review runs on the
		// platform key, with no tenant policy and no tenant on the
		// run row. So the attribution is required, and a lookup that
		// cannot answer fails the delivery closed.
		if h.store == nil {
			return resolvedIntent{}, res, fmt.Errorf("the data layer is disabled; the verified tenant %q cannot be resolved", args.verifiedTenantID)
		}
		t, err := h.store.GetTenant(ctx, args.verifiedTenantID)
		if err != nil {
			if errors.Is(err, store.ErrUnknownTenant) {
				// The tenant is gone. The delivery verified for a
				// tenant that no longer exists, so there is nothing
				// to attribute the work to: refuse it.
				res.Outcome = outcomeRefused
				res.ResetReason = "no_tenant"
				res.Detail = fmt.Sprintf("the delivery verified for tenant %q, which no longer exists", args.verifiedTenantID)
				h.logger.Warn("verified tenant no longer exists",
					"delivery", args.delivery,
					"tenant", args.verifiedTenantID)
				return resolvedIntent{}, res, nil
			}
			// A store that cannot answer is not an answer. The
			// delivery is refused, and it is refused the way the
			// pause gate refuses an unverifiable pause: the pause
			// state could not be read either, so the ack names the
			// outage and promises no reset. The delivery is not run
			// unattributed, and nothing is written.
			h.logger.Error("verified tenant lookup failed",
				"delivery", args.delivery,
				"tenant", args.verifiedTenantID,
				"err", err)
			res.Outcome = outcomeRateLimited
			res.ResetReason = "pause_unverified"
			res.Detail = rateLimitedDetail("pause_unverified", time.Time{})
			return resolvedIntent{}, res, nil
		}
		tenantID, priorityClass = t.ID, t.PriorityClass
		reviewMaxDepth = reviewMaxDepthForPlan(t.Plan)
		tenantFacts.Plan = t.Plan
	}

	// #462: the Free plan is public-repository only. A private
	// repo on a Free tenant gets no run — refused here, at the
	// one ingress every webhook delivery passes — and never a
	// silent upgrade to a paid plan. The onboarding stamp
	// plus this gate are the two enforcement points the
	// decision names.
	//
	// Visibility arrives tri-state. The webhook paths carry
	// the payload's answer; the on-demand POST and the queued
	// drains fetch the pull request first and mark the args
	// requireRepoVisibility, so for them an unknown answer
	// fails closed (rate-limited unverified, the pause-gate
	// shape: the next attempt re-fetches). The one path that
	// submits with unknown visibility and no requirement is
	// the coalesced follow-up: its pending head exists only
	// because a delivery or a run for this repository already
	// passed this gate, so the follow-up inherits that
	// verdict rather than re-deriving it.
	if tenantFacts.Plan == store.PlanFree && args.repoVisibility == repoVisibilityPrivate {
		res.Outcome = outcomeRefused
		res.ResetReason = "free_tier_private_repo"
		res.Detail = fmt.Sprintf("the Free plan covers public repositories only; %s/%s is private", args.owner, args.repo)
		h.logger.Info("free tier private repo refused",
			"delivery", args.delivery,
			"tenant", tenantID,
			"repo", args.owner+"/"+args.repo)
		return resolvedIntent{}, res, nil
	}
	if tenantFacts.Plan == store.PlanFree && args.requireRepoVisibility && args.repoVisibility == repoVisibilityUnknown {
		h.logger.Error("free tier repo visibility unverified",
			"delivery", args.delivery,
			"tenant", tenantID,
			"repo", args.owner+"/"+args.repo)
		res.Outcome = outcomeRateLimited
		res.ResetReason = "repo_visibility_unverified"
		res.Detail = rateLimitedDetail("repo_visibility_unverified", time.Time{})
		return resolvedIntent{}, res, nil
	}

	// #464: the billing-mode gates, beside the Free gate above.
	// A Free tenant must carry a BYOK substrate (its plan has
	// no platform allowance); a platform-mode tenant whose
	// monthly allowance is spent stops hard — refused, with
	// the "switch to BYOK or upgrade" detail, never metered
	// overage. A store that cannot answer fails closed the
	// way the pause gate does: the ack names the outage.
	if h.store != nil && tenantID != "" {
		t, terr := h.store.GetTenant(ctx, tenantID)
		if terr != nil {
			h.logger.Error("billing gate tenant lookup failed",
				"delivery", args.delivery, "tenant", tenantID, "err", terr)
			res.Outcome = outcomeRateLimited
			res.ResetReason = "platform_budget_unverified"
			res.Detail = rateLimitedDetail("platform_budget_unverified", time.Time{})
			return resolvedIntent{}, res, nil
		}
		if t.Plan == store.PlanFree {
			hasBYOK, herr := h.store.TenantHasBYOK(ctx, tenantID)
			if herr != nil {
				h.logger.Error("free tier byok lookup failed",
					"delivery", args.delivery, "tenant", tenantID, "err", herr)
				res.Outcome = outcomeRateLimited
				res.ResetReason = "platform_budget_unverified"
				res.Detail = rateLimitedDetail("platform_budget_unverified", time.Time{})
				return resolvedIntent{}, res, nil
			}
			if !hasBYOK {
				res.Outcome = outcomeRefused
				res.ResetReason = "free_tier_byok_required"
				res.Detail = "the Free plan runs on your own provider key (BYOK); configure a provider profile or OpenRouter key to run reviews"
				h.logger.Info("free tier without BYOK refused",
					"delivery", args.delivery, "tenant", tenantID)
				return resolvedIntent{}, res, nil
			}
		} else {
			budget, berr := h.store.PlatformBudgetFor(ctx, t, time.Now().UTC())
			if berr != nil {
				h.logger.Error("platform budget lookup failed",
					"delivery", args.delivery, "tenant", tenantID, "err", berr)
				res.Outcome = outcomeRateLimited
				res.ResetReason = "platform_budget_unverified"
				res.Detail = rateLimitedDetail("platform_budget_unverified", time.Time{})
				return resolvedIntent{}, res, nil
			}
			if budget.Exhausted {
				res.Outcome = outcomeRefused
				res.ResetReason = "platform_budget_exhausted"
				res.Detail = fmt.Sprintf("platform token allowance exhausted ($%.2f of $%.2f this month); switch to BYOK or upgrade", budget.SpentUSD, budget.BudgetUSD)
				h.logger.Info("platform budget exhausted",
					"delivery", args.delivery, "tenant", tenantID,
					"spent_usd", budget.SpentUSD, "budget_usd", budget.BudgetUSD)
				return resolvedIntent{}, res, nil
			}
		}
	}

	// BOOP-562 (#1072): consult the durable routing table for
	// webhook-driven ingress before building an intent or enqueueing a
	// workflow. A disabled rule refuses dispatch cleanly; an enabled
	// rule naming a missing profile fails closed with
	// store.ErrUnknownProfile.
	routedProfile := ""
	if args.eventType != "" {
		profileName, enabled, err := h.resolveRoutingProfile(ctx, tenantID, args.eventType)
		if err != nil {
			return resolvedIntent{}, res, fmt.Errorf("resolve routing rule for %q: %w", args.eventType, err)
		}
		if !enabled {
			res.Outcome = outcomeRefused
			res.ResetReason = "routing_disabled"
			res.Detail = fmt.Sprintf("routing rule for event %q is disabled", args.eventType)
			h.logger.Info("routing rule disabled",
				"delivery", args.delivery,
				"tenant", tenantID,
				"event", args.eventType)
			return resolvedIntent{}, res, nil
		}
		routedProfile = profileName
	}

	// BOOP-565 (the one receiver routing the auto_fix flag
	// performs — the maintainer's 2026-11-18 call): a run whose
	// resolved flags carry auto_fix=true is dispatched as
	// review-autofix, whose token carries contents: write and pushes
	// only to the branch the run is given — so an auto-fix review
	// and a plain review of one head SHA are two runs with two ids,
	// and the fix stage's gate holds for the plain review. Every
	// other flag gates runner behavior only, never routing.
	// Fail-open: an unresolvable set is review behaviour, the
	// conservative default.
	runFlags := h.resolveFeatureFlagSetForSubmit(ctx, tenantID, args.owner, args.repo, args.triggeredByUserID)
	// #465: the tier gate sits over the flag. An ineligible
	// plan loses the flag entirely (logged), so neither the
	// profile routing nor the runner's fix stage can arm.
	autoFixEligible := store.PlanSpecFor(tenantFacts.Plan).AutoFixEligible
	if runFlags[flagAutoFix] && !autoFixEligible {
		h.logger.Info("auto_fix flag stripped: plan does not buy auto-fix",
			"delivery", args.delivery, "tenant", tenantID, "plan", string(tenantFacts.Plan))
		delete(runFlags, flagAutoFix)
	}
	runProfile := routedProfile
	if runProfile == "" || runProfile == store.ProfileReview {
		runProfile = profileForFlags(runFlags, autoFixEligible)
	}

	intent := ReviewIntent{
		TenantID: tenantID,
		Owner:    args.owner,
		Repo:     args.repo,
		PRNumber: args.number,
		// BOOP-559: a review names its pull request as the anchor.
		// The number stays on the row as an attribute for the
		// existing PR-scoped queries; the anchor also rides the
		// identity's hash.
		AnchorType:      string(store.AnchorTypePR),
		AnchorRef:       strconv.Itoa(args.number),
		HeadSHA:         args.headSHA,
		PreviousHeadSHA: args.previousHeadSHA,
		BaseRef:         args.baseRef,
		PRTitle:                capUTF8Bytes(args.prTitle, maxPRTitleBytes),
		PRBody:                 capUTF8Bytes(args.prBody, maxPRBodyBytes),
		StackPlanJSON:          args.stackPlanJSON,
		StackVectorJSON:        args.stackVectorJSON,
		StackAncestorDeltaJSON: args.stackAncestorDeltaJSON,
		// The profile is the facet (BOOP-522): one axis, so a
		// Job's name and its run's profile agree by construction.
		Profile: runProfile,
		// The attempt the caller decided, when it decided one: the
		// on-demand path resolves the attempt itself, because its
		// slot check has already answered whether this is a
		// deliberate re-review.
		Attempt:           args.attempt,
		Reason:            args.reason,
		DeliveryID:        args.delivery,
		CohortUserID:      args.triggeredByUserID,
		TriggeredBy:       args.triggeredBy,
		InstallationID:    args.installationID,
		StatusCommentID:   args.statusCommentID,
		ReactionCommentID: args.reactionCommentID,
		ExplicitRerun:     args.explicitRerun,
		ParentRunID:       args.parentRunID,
		PriorityClass:     priorityClass,
		ReviewMaxDepth:    reviewMaxDepth,
		// BOOP-309: the diff-size routing table.
		ModelRoutingJSON: h.cfg.ModelRoutingJSON,
		// BOOP-566 / BOOP-567: the isolation. Both fields stay empty
		// unless the flag is on, so a default install keeps today's
		// behaviour: the pod runs under the cluster's default
		// runtime, on any node.
		RuntimeClass: h.cfg.Isolation.RuntimeClass,
		NodeSelector: h.cfg.Isolation.NodeSelector,
	}

	// The canonical name rides every answer, including a refusal:
	// the ack names the run the delivery would have created.
	res.JobName = intent.JobName()

	// The predicate gates and inline configuration read. They run in
	// order through evaluateReviewGates so a request refused by pause,
	// allow-list, or budget never reads the tenant_config row, and the
	// empty-skill-set gate (422) runs immediately after the read.
	inline, gate, gerr := h.evaluateReviewGates(ctx, intent, args.labels, func() *tenantInline {
		return h.resolveTenantConfigInline(ctx, tenantID)
	})
	if gerr != nil {
		return resolvedIntent{}, gate, gerr
	}
	if gate.Outcome != outcomeAccepted {
		return resolvedIntent{}, gate, nil
	}

	// BOOP-15: tenant PVC lookup. The receiver resolves
	// the per-tenant-repo PVC name from the tenant_repo
	// row at submit time. A missing or non-ready row
	// returns empty strings; the Job template then
	// keeps the legacy EmptyDir work volume and the
	// runner's cloneRepo falls through to the legacy
	// clone path.
	//
	// BOOP-16: the same lookup also returns the Lease
	// name (boop-<tenant>-<owner>-<name>-lock) for the
	// per-repo serialisation guard. The helper returns
	// all three values; the PVC is consumed by buildJob
	// and the Lease name by the acquire call in the submit
	// service.
	pvcName, pvcSubPath, leaseName := h.resolveTenantPVCLease(ctx, args.installationID, args.owner, args.repo)
	intent.PVCName = pvcName
	intent.PVCSubPath = pvcSubPath
	intent.LeaseName = leaseName

	// BOOP-551: the isolated mode. See repo_mode.go for the
	// canonical statement of the two modes. The short version: the
	// mode's Lease name goes empty here, because nothing two reviews
	// of one repository share needs a serialisation lock. The mode
	// reaches the runner through the Job's env vars.
	intent.Isolated = IsIsolatedMode(h.cfg.RepoMode)
	if intent.Isolated {
		intent.LeaseName = ""
		// The quota sizes the private work volume, and the private
		// work volume only exists in the isolated mode. The re-run
		// path stamps it the same way, so a shared-mode intent
		// carries no field nothing reads.
		intent.StorageQuotaGB = storageQuotaGB
	}

	// BOOP-510 + BOOP-511: a same-SHA submit whose prior Job TTL-reaped.
	// claimJobSlot and checkJobSlot probe the K8s namespace, where a
	// Job lives exactly TTLSecondsAfterFinished (1h); the runs table
	// does not. When a canonical run row already exists in a terminal
	// state:
	//   - explicit re-review triggers (the on-demand POST, the @BoopPr
	//     review comment) take the next attempt with parent_run_id
	//     anchored on the prior run (BOOP-510), so the runner's
	//     resume-on-start reads an empty stage state instead of the
	//     prior run's passed list (the 2026-11-12 PR #973 no-op).
	//   - non-explicit webhook submits (pull_request redeliveries,
	//     reopened PRs with an unchanged head, or coalesced dispatches)
	//     ack duplicate and create no Job (BOOP-511), instead of
	//     re-submitting under the prior run's id and overwriting it.
	// Only a terminal prior row qualifies: a running or pending row is
	// the crash-recovery path (BOOP-370 resumes the same run id by
	// design) and keeps the canonical name with no duplicate ack
	// (PR #979 F2).
	//
	// The placement is after the tenant, pause, and budget gates on
	// purpose: a store outage must keep the gate's pause_unverified
	// classification instead of surfacing first as a naming lookup
	// failure (TestSubmitJobCore_StoreOutageFailsClosedAtPauseGate
	// pins that). A first review (no row), a caller that already
	// named and parented the run (the dashboard re-run, a retrigger),
	// and a data-layer-disabled submit are untouched.
	if h.store != nil && intent.ParentRunID == "" && intent.Attempt == 0 {
		read, _ := h.runRead()
		prior, err := read.GetRun(ctx, intent.JobName())
		if err != nil && !errors.Is(err, store.ErrUnknownRun) {
			// Fail closed: a store hiccup must not read as "no
			// prior run" and hand the colliding canonical name
			// to a submit that would then inherit the prior
			// run's state.
			return resolvedIntent{}, res, fmt.Errorf("prior run lookup: %w", err)
		}
		if err == nil && !runAllowsRerun(prior.Status) {
			// The run row exists and is not terminal: this submit
			// resumes it. The row already carries the review number
			// it was given, so the resumed run keeps that number.
			//
			// Without this the count below would include the row
			// this very submit wrote, and the retry would answer a
			// different number than the first attempt did: a run
			// that failed to create its Job would be reviewed as
			// the pull request's second review.
			intent.ReviewNumber = prior.ReviewNumber
		}
		if err == nil && runAllowsRerun(prior.Status) {
			if !intent.ExplicitRerun && !prior.Stale {
				h.logger.Info("duplicate submit, canonical run already terminal",
					"delivery", args.delivery, "prior", prior.ID, "status", prior.Status)
				res.Outcome = outcomeDuplicate
				// Name the run explicitly: submitJob renders the
				// duplicate ack from JobName, not Detail, and this
				// branch must not depend on the constructor line
				// above staying put.
				res.JobName = intent.JobName()
				res.Detail = intent.JobName()
				return resolvedIntent{}, res, nil
			}
			// BOOP-522: the attempt number is the count of the runs
			// already recorded for this coordinate, so the re-run's
			// identity differs from the canonical one and its Job
			// name does too.
			count, cerr := h.store.CountRunsForCoordinate(ctx, tenantID, args.owner, args.repo, args.number, runProfile)
			if cerr != nil {
				return resolvedIntent{}, res, fmt.Errorf("count reruns: %w", cerr)
			}
			intent.ParentRunID = intent.JobName()
			intent.Attempt = count
			h.logger.Info("same-SHA submit takes the rerun name",
				"delivery", args.delivery, "prior", prior.ID, "job", intent.JobName())
		}
	}

	// BOOP-524: the review number is resolved once, from the
	// coordinate. It is the attempt dimension of the pull request:
	// the first review of a pull request is 1.
	//
	// A resumed run keeps the number its row already carries, so
	// the number is resolved only when there is no row to resume.
	if intent.ReviewNumber == 0 {
		reviewNumber, rerr := h.resolveReviewNumber(ctx, h.issueClient(args.installationID), tenantID, args.owner, args.repo, args.number, runProfile)
		if rerr != nil {
			return resolvedIntent{}, res, rerr
		}
		intent.ReviewNumber = reviewNumber
	}

	// #1364 + #1367: resolve stacked-PR plan and stack vector only when
	// the stack_plan flag is enabled for this run (after all predicate
	// and duplicate gates), so flag-off tenants never pay for a GitHub
	// open-PR list call.
	if intent.StackPlanJSON == "" && runFlags[flagStackPlan] {
		var prLister openPRLister
		if h.ghClient != nil && args.installationID > 0 {
			prLister = h.ghClient.ClientFor(args.installationID)
		}
		planJSON, vectorJSON := h.resolveStackPlanAndVector(ctx, prLister, resolveStackPlanArgs{
			TenantID:       tenantID,
			Owner:          args.owner,
			Repo:           args.repo,
			DefaultBranch:  args.defaultBranch,
			BaseRef:        args.baseRef,
			ReviewedAuthor: args.prAuthorLogin,
		})
		intent.StackPlanJSON = planJSON
		if intent.StackVectorJSON == "" {
			intent.StackVectorJSON = vectorJSON
		}
	}

	res.JobName = intent.JobName()
	res.ParentRunID = intent.ParentRunID
	return resolvedIntent{Intent: intent, Inline: inline, Flags: runFlags}, res, nil
}

// resolveIntentFromOnDemand resolves the intent for an on-demand
// request.
//
// The on-demand request is a delivery with two differences: the
// tenant is the session's tenant (the session authorizes it, not an
// HMAC), and the caller has already decided whether this is a
// deliberate re-review of a head SHA that was reviewed before. The
// slot check that decides it is the caller's: it answers 409 for a
// review still in flight, and it runs before the rate limiter's token
// is spent.
func (h *Handler) resolveIntentFromOnDemand(ctx context.Context, args submitJobArgs) (resolvedIntent, submitJobResult, error) {
	return h.resolveIntentFromDelivery(ctx, args)
}

// resolveIntentFromPriorRun resolves the intent for a re-run of a
// prior run (the dashboard's and the CLI's re-run).
//
// The re-run is the same tenant's review of the same pull request and
// the same head SHA, with the next attempt. What it inherits from the
// prior run is the cohort (the feature-flag bucket of the review it
// re-runs, so the re-run lands in the same rollout), the retrigger
// coordinates, and the review depth the tenant's plan buys.
//
// The re-run takes no Lease: it is operator-initiated and may
// legitimately run while the review it re-runs is still going. That
// is the one difference the shared submit service has to carry, and
// it is carried by the intent's empty LeaseName.
func (h *Handler) resolveIntentFromPriorRun(ctx context.Context, prior store.Run, reason string, target RerunTarget) (resolvedIntent, error) {
	// EH-008: the count + insert has a TOCTOU race
	// when two re-runs of the same prior race. We
	// retry with count+1 when the store's UNIQUE
	// constraint fires; the bounded loop caps the
	// "stuck" surface if the race is somehow hotter
	// than the design assumes.
	anchorType, anchorRef := prior.Anchor()
	count, err := h.countRunsForAnchor(ctx, prior.TenantID, prior.Owner, prior.Repo, anchorType, anchorRef, prior.PRNumber, store.FacetOrDefault(prior.Facet))
	if err != nil {
		return resolvedIntent{}, fmt.Errorf("count reruns: %w", err)
	}

	// Resolve flags in the ORIGINAL review's cohort, not bucket 0: the
	// rerun re-runs the same review, so instead of placing it inside
	// every rollout it uses the user who triggered the original run as
	// recorded on the PR row (BOOP-31). A missing PR row or a zero id
	// (legacy runs) falls back to bucket 0 — the pre-existing behavior.
	var cohort int64
	var prTitle string
	if pr, err := h.store.GetPR(ctx, prior.TenantID, prior.Owner, prior.Repo, prior.PRNumber); err == nil {
		if pr.TriggeredByUserID != 0 {
			cohort = pr.TriggeredByUserID
		}
		prTitle = capUTF8Bytes(pr.Title, maxPRTitleBytes)
	}

	// BOOP-559: a re-run keeps the prior run's anchor. It is the
	// same run with the next attempt, even when the subject is not
	// a pull request. anchorType / anchorRef were resolved above for
	// the attempt count, so the name and the row use one value.
	intent := ReviewIntent{
		TenantID:   prior.TenantID,
		Owner:      prior.Owner,
		Repo:       prior.Repo,
		PRNumber:   prior.PRNumber,
		AnchorType: anchorType,
		AnchorRef:  anchorRef,
		HeadSHA:    prior.CommitSHA,
		// A re-run does not chain: the prior's previous head SHA is
		// irrelevant.
		PreviousHeadSHA: "",
		BaseRef:         prior.BaseRef,
		PRTitle:         prTitle,
		StackVectorJSON: prior.StackVector,
		// A re-run runs the profile the prior run ran under.
		Profile:      store.FacetOrDefault(prior.Facet),
		Attempt:      count,
		Reason:       "rerun: " + reason,
		CohortUserID: cohort,
		// BOOP-368 / BOOP-369: the retrigger. The runner owns
		// the stage vocabulary, so the receiver passes the name
		// through untouched; an empty stage means "resume" and the
		// runner continues from where the prior run stopped.
		RetriggerScope: target.Scope,
		RetriggerStage: target.Stage,
		InstallationID: prior.InstallationID,
		ExplicitRerun:  true,
		ParentRunID:    prior.ID,
		LineageRerun:   true,
		// BOOP-329: the deepest review depth the tenant's plan
		// buys. Without it the rerun Job carries an empty
		// BOOP_REVIEW_MAX_DEPTH, and the runner reads that as no
		// cap: a Base-plan rerun could select apex and record
		// apex on the stats row.
		ReviewMaxDepth: h.reviewMaxDepthForTenant(ctx, prior.TenantID),
		// BOOP-309: the diff-size routing table.
		ModelRoutingJSON: h.cfg.ModelRoutingJSON,
		// BOOP-566 / BOOP-567: the isolation. The re-run path
		// builds its own intent, so without these the re-run's Job
		// would carry no runtime class and no node selection, and a
		// re-run would quietly drop the sandbox the original review
		// ran under while the flag is on. Both stay empty unless
		// the flag is on, so a default install is unchanged.
		RuntimeClass: h.cfg.Isolation.RuntimeClass,
		NodeSelector: h.cfg.Isolation.NodeSelector,
	}

	// BOOP-551: the re-run gets the same working tree the original
	// review had, in the mode the receiver runs in: a private
	// directory and a git cache on the tenant PVC. The re-run takes
	// no Lease either way: it is operator-initiated and may
	// legitimately run while the review it re-runs is still going.
	// See repo_mode.go for the mode.
	if IsIsolatedMode(h.cfg.RepoMode) {
		pvcName, pvcSubPath, _ := h.resolveTenantPVCLease(ctx, prior.InstallationID, prior.Owner, prior.Repo)
		intent.Isolated = true
		intent.PVCName = pvcName
		intent.PVCSubPath = pvcSubPath
		intent.StorageQuotaGB = h.tenantStorageQuotaGB(ctx, prior.TenantID)
	}

	// BOOP-524: the review number is resolved once, from the
	// coordinate.
	reviewNumber, rerr := h.resolveReviewNumber(ctx, h.issueClient(prior.InstallationID), prior.TenantID, prior.Owner, prior.Repo, prior.PRNumber, store.FacetOrDefault(prior.Facet))
	if rerr != nil {
		return resolvedIntent{}, rerr
	}
	intent.ReviewNumber = reviewNumber

	// BOOP-30: the tenant's inline configuration, so a rerun behaves
	// like the original review: skills, custom skills, models, persona,
	// feature flags, and the per-PR-type pools. The rerun path had
	// omitted all of these, so a rerun silently reverted to the
	// static defaults — the same class as the PR #135
	// OPENROUTER_MODEL omission (review follow-up). An empty
	// tenant_id (a legacy run) skips the tenant-scoped resolvers.
	inline := h.resolveTenantConfigInline(ctx, prior.TenantID)

	return resolvedIntent{Intent: intent, Inline: inline}, nil
}

// Closed failure-class vocabulary for
// boop_job_submission_failures_total (#872). Bounded cardinality:
// never key on a PR title, run id, error text or tenant credential.
const (
	submissionFailIntent          = "intent"
	submissionFailBuildSpec       = "build_spec"
	submissionFailEmptySkillSet   = "empty_skill_set"
	submissionFailCredentials     = "credentials"
	submissionFailProfile         = "profile"
	submissionFailStore           = "store"
	submissionFailLease           = "lease"
	submissionFailCreateJob       = "create_job"
	submissionFailSecret          = "secret"
	submissionFailWorkflowEnqueue = "workflow_enqueue"
	submissionFailOther           = "other"
)

// recordSubmissionFailure increments the submission-failure counter at
// the actual error branch. Kept separate from the returned error so
// every existing caller's error chain and HTTP status mapping stay
// unchanged.
func (h *Handler) recordSubmissionFailure(class string) {
	h.CounterAccess().IncJobSubmissionFailure(class)
}

// submissionFailureClass maps an intent-resolution error onto the
// closed vocabulary (the finer classes are recorded at their sites in
// submitIntent / enqueueIntent).
func submissionFailureClass(err error) string {
	switch {
	case errors.Is(err, errBuildJobSpec):
		return submissionFailBuildSpec
	case errors.Is(err, errEmptySkillSet):
		return submissionFailEmptySkillSet
	default:
		return submissionFailIntent
	}
}

// submitIntent creates the Job for an intent.
//
// It is the only code that calls buildJob and createJob (BOOP-524),
// and the ordering it keeps is the ordering every path has always
// had:
//
//  1. the runs row is written,
//  2. the Lease is acquired,
//  3. the Job is created.
//
// The order is load-bearing. The runner's first telemetry POST has to
// find the run row (QUB-101), and the Lease has to be held before the
// pod starts (BOOP-16).
func (h *Handler) submitIntent(ctx context.Context, resolved resolvedIntent) (submitJobResult, error) {
	intent := resolved.Intent
	inline := resolved.Inline
	res := submitJobResult{JobName: intent.JobName(), ParentRunID: intent.ParentRunID}

	// Resolve JOB_IMAGE fresh from the boop-config ConfigMap instead
	// of using the env-var snapshot captured at startup. ArgoCD
	// updates the ConfigMap digest without redeploying the receiver
	// Deployment, so the env-var value goes stale until the next
	// receiver restart. Reading on each submit (one extra K8s API
	// call per webhook, webhook rate is bounded) keeps the Job in
	// sync with whatever digest sync-image-digests just landed.
	// Falls back to the env-var snapshot if the API read fails so
	// a transient API hiccup doesn't block a review; the fallback
	// counter escalates to Error-level logging after
	// consecutiveFallbackAlertAt uses in a row.
	image, _ := h.resolveJobImageForSubmit(ctx)

	// BOOP-44 D1: the feature-flag stamp, and the BOOP-565
	// auto_fix routing answer, from the set the intent resolved once
	// at construction. The rerun path carries no set on the intent,
	// so it resolves fresh here — the same answer the env stamp
	// always got, at the price of one indexed read.
	runFlags := resolved.Flags
	if runFlags == nil {
		runFlags = h.resolveFeatureFlagSetForSubmit(ctx, intent.TenantID, intent.Owner, intent.Repo, intent.CohortUserID)
	}
	featureFlagsJSON := marshalFeatureFlags(runFlags)

	// BOOP-49: the pr_type_experts default pools. Global (not
	// per-tenant); resolved at submit time so an admin edit takes
	// effect on the next Job. Empty when the store is disabled or the
	// table has no rows — the runner's static map applies.
	prTypeExpertsJSON := h.resolvePRTypeExpertsJSON(ctx)

	// BOOP-40 (review B1): the tenant's BYOK OpenRouter
	// key resolves BEFORE buildJob and the run-row write —
	// a stored key the KMS cannot decrypt fails the
	// submission (5xx; GitHub redelivers, the on-demand POST
	// surfaces the error) rather than silently downgrading the
	// Job to the platform key while the tenant believes
	// BYOK is active.
	// A saved review provider wins over the legacy platform/BYOK path.
	// Its key is decrypted here; a failure fails the submission, never
	// silently falling back.
	// An unattributed run has no tenant to resolve credentials for:
	// it keeps the platform key (BOOP-294).
	var providerBundle TenantProviderBundle
	var byokKey string
	var providerErr error
	if intent.TenantID != "" {
		providerBundle, byokKey, providerErr = h.resolveReviewCredentials(ctx, intent.TenantID)
		if providerErr != nil {
			h.logger.Error("tenant provider credentials failed; refusing submit", "tenant", intent.TenantID, "delivery", intent.DeliveryID, "err", providerErr)
			h.recordSubmissionFailure(submissionFailCredentials)
			// The run row is not yet written and no Job exists — the
			// vectors are clean. GitHub's 5xx retry policy replays the
			// delivery once the KMS issue clears; the on-demand POST
			// answers 500 the same way.
			return res, providerErr
		}
		// #464: the stored billing mode decides whose key the
		// Job runs on. Platform mode discards the tenant
		// substrate (the allowance gate already ran at intent
		// resolution; the Job must not quietly spend the
		// tenant's own key); BYOK mode keeps the resolved
		// credentials. An unattributable tenant fails the
		// submission closed, like a decrypt failure above.
		if h.store != nil {
			tenant, terr := h.store.GetTenant(ctx, intent.TenantID)
			if terr != nil {
				h.logger.Error("billing mode lookup failed; refusing submit", "tenant", intent.TenantID, "delivery", intent.DeliveryID, "err", terr)
				h.recordSubmissionFailure(submissionFailStore)
				return res, terr
			}
			if tenant.EffectiveBillingMode() == store.BillingModePlatform {
				byokKey = ""
				providerBundle = TenantProviderBundle{}
			}
		}
	}

	// BOOP-538: the runner profile. An unknown profile is refused
	// here, before a Job is built: the receiver does not build a Job
	// it cannot describe.
	profile, perr := h.resolveProfile(ctx, intent.Profile)
	if perr != nil {
		h.recordSubmissionFailure(submissionFailProfile)
		return res, perr
	}

	job, err := buildJob(templateVars{
		Owner:             intent.Owner,
		Repo:              intent.Repo,
		Number:            strconv.Itoa(intent.PRNumber),
		SHA:               intent.HeadSHA,
		SHA7:              store.ShortSHA(intent.HeadSHA),
		BaseRef:           intent.BaseRef,
		PreviousHeadSHA:   intent.PreviousHeadSHA,
		PRTitle:                intent.PRTitle,
		PRBody:                 intent.PRBody,
		StackPlanJSON:          intent.StackPlanJSON,
		StackVectorJSON:        intent.StackVectorJSON,
		StackAncestorDeltaJSON: intent.StackAncestorDeltaJSON,
		CodingPlanItemJSON:     intent.CodingPlanItemJSON,
		ForemanSliceJSON:       intent.ForemanSliceJSON,
		LearningContextJSON:    intent.LearningContextJSON,
		Image:                  image,
		StatusCommentID:   strconv.FormatInt(intent.StatusCommentID, 10),
		ReactionCommentID: strconv.FormatInt(intent.ReactionCommentID, 10),
		ReviewNumber:      strconv.Itoa(intent.ReviewNumber),
		InstallationID:    strconv.FormatInt(intent.InstallationID, 10),
		// QUB-99: BOOP_SENDER_LOGIN so the runner can render
		// the "Triggered by @user" attribution on its
		// runner-created initial status comment. Empty for the
		// pull_request path.
		TriggeredBy: intent.TriggeredBy,
		BotLogin:    h.cfg.BotLogin,
		JobName:     intent.JobName(),
		// BOOP-522: the identity's tenant and facet ride the Job.
		TenantID: intent.TenantID,
		Facet:    profile.Name,
		// Public tenant run-view link (BOOP_RUN_URL) the runner
		// renders in the summary footer. Empty when PUBLIC_API_URL
		// is unset — the runner then renders the label unlinked;
		// it never prints the in-cluster DashboardURL.
		RunURL: h.publicRunURL(intent.TenantID, intent.JobName()),
		// Public tenant PR-view link (BOOP_PR_URL) the runner
		// renders as the summary footer's PR link. Same empty
		// semantics as RunURL.
		PRURL:          h.publicPRURL(intent.TenantID, intent.Owner, intent.Repo, intent.PRNumber),
		DashboardURL:   h.receiverServiceURL(),
		JobTokenSecret: h.cfg.JobTokenSecret,
		// BOOP-307: forwarded into the Job env as
		// BOOP_CI_ARTIFACT_PATH. Empty = no CI artifact.
		CIArtifactPath: h.cfg.CIArtifactPath,
		// BOOP-309: the diff-size routing table. Without it on
		// the Job, turning the flag on would route nothing — the
		// runner has no table to match the diff against.
		ModelRoutingJSON: intent.ModelRoutingJSON,
		// BOOP-538: the resolved profile.
		Profile: profile,
		// BOOP-566 / BOOP-567: the isolation. Both fields stay empty
		// unless the flag is on, so a default install keeps today's
		// behaviour: the pod runs under the cluster's default runtime,
		// on any node.
		RuntimeClass: intent.RuntimeClass,
		NodeSelector: intent.NodeSelector,
		// BOOP-15: tenant PVC. Empty when the
		// tenant_repo row is missing or not ready;
		// the buildJob helper swaps in the legacy
		// EmptyDir work volume automatically.
		PVCName:    intent.PVCName,
		PVCSubPath: intent.PVCSubPath,
		// BOOP-551: the isolated mode and the tenant's storage
		// quota, which sizes the private work volume.
		Isolated:       intent.Isolated,
		StorageQuotaGB: intent.StorageQuotaGB,
		// BOOP-329: the plan's deepest review depth. Empty
		// when the tenant could not be resolved, and then the
		// runner applies the base tier — the tight end.
		ReviewMaxDepth: intent.ReviewMaxDepth,
		// BOOP-20: per-tenant PriorityClass. Empty
		// when the tenant lookup fails (legacy single-
		// tenant path) or the value is one we don't yet
		// recognise. buildJob treats an empty value as
		// "use the cluster default" — omitting the
		// `priorityClassName` field rather than
		// referencing one the API server may not
		// recognise at startup time.
		PriorityClass: intent.PriorityClass,
		// Forwarded into BOOP_LLM_PROVIDER. The runner selects its
		// provider from this value; empty means openrouter.
		LLMProvider: h.cfg.LLMProvider,
		// QUB-106: forwarded into OPENROUTER_MODEL. The
		// receiver's Config.OpenRouterModel is sourced from
		// the OPENROUTER_MODEL env var on the receiver
		// Deployment; the runner reads it as
		// ctx.openrouterModel and calls the OpenRouter SDK
		// with it; an empty value here is preserved so the
		// runner's existing "unset or empty" throw surfaces
		// the misconfiguration instead of silently
		// succeeding.
		OpenRouterModel: h.cfg.OpenRouterModel,
		// App identity forwarded verbatim. See Config for
		// the rationale; the runner's buildAppIdentity
		// drops empty values before constructing the SDK
		// client, so a missing config field is a no-op
		// (no blank HTTP-Referer header).
		OpenRouterHTTPReferer:   h.cfg.OpenRouterHTTPReferer,
		OpenRouterAppTitle:      h.cfg.OpenRouterAppTitle,
		OpenRouterAppCategories: h.cfg.OpenRouterAppCategories,
		// BOOP-30: per-tenant config inline. The
		// resolver returns nil for a missing row and
		// empty strings for table-default documents;
		// jobbuilder skips the env vars on empty so the
		// runner's built-in defaults apply when the
		// operator has not tuned anything.
		PersonaConfig:   inlinePersona(inline),
		PersonaAddendum: inlinePersonaAddendum(inline),
		PersonaSlug:     inlinePersonaSlug(inline),
		SkillsJSON:      inlineSkillsJSON(inline),
		SkillQuota:      inlineSkillQuota(inline),
		SkillsTier:      inlineSkillsTier(inline),
		PacketSetJson:   inlinePacketSetJSON(inline),
		ModelsConfig:    inlineModels(inline),
		DefaultSkillSet: inlineDefaultSkillSet(inline),
		CustomSkills:    inlineCustomSkills(inline),
		FeatureFlags:    featureFlagsJSON,
		PRTypeExperts:   prTypeExpertsJSON,
		RunnerImage:     inlineRunnerImage(inline),
		RunnerResources: inlineRunnerResources(inline),
		// BOOP-40 (review B1): decrypted above, after the
		// gates. A decrypt failure already returned — the
		// value is either "" (no stored key; the platform
		// key applies) or the tenant's real key.
		TenantOpenRouterKey: byokKey,
		ProviderConfigJSON:  providerBundle.ConfigJSON,
		ProviderKey:         providerBundle.Key,
		// BOOP-368 / BOOP-369: the retrigger.
		RetriggerScope: intent.RetriggerScope,
		RetriggerStage: intent.RetriggerStage,
	}, h.cfg.TargetNamespace)
	if err != nil {
		// Base-ref or installation-id validation
		// failure: caller renders 411 (the sentinel
		// submitJobCore returns here so the webhook
		// wrapper can distinguish 411 from 500).
		h.recordSubmissionFailure(submissionFailBuildSpec)
		return res, fmt.Errorf("%w: %v", errBuildJobSpec, err)
	}
	// BOOP-525: the workflow derives its receive timeout from the
	// Job's own deadline. Read it from the built spec rather than
	// recomputing it here, so the two never disagree. The duplicate
	// path below still has it: the Job was built before the create
	// hit AlreadyExists.
	if job.Spec.ActiveDeadlineSeconds != nil {
		res.ActiveDeadlineSeconds = *job.Spec.ActiveDeadlineSeconds
	}

	// QUB-110: parent-run id threaded into the Job. The runner
	// reads BOOP_PARENT_RUN_ID when populating the prompt's
	// PRIOR_RUN_CONTEXT block. It is also a Job annotation, so
	// `kubectl describe` answers the same question.
	if intent.ParentRunID != "" {
		if job.Spec.Template.ObjectMeta.Annotations == nil {
			job.Spec.Template.ObjectMeta.Annotations = map[string]string{}
		}
		job.Spec.Template.ObjectMeta.Annotations["boop/parent-run-id"] = intent.ParentRunID
		job.Spec.Template.Spec.Containers[0].Env = append(
			job.Spec.Template.Spec.Containers[0].Env,
			corev1.EnvVar{Name: "BOOP_PARENT_RUN_ID", Value: intent.ParentRunID},
		)
	}

	// The run row. The re-run path's row is a lineage row: it links
	// the prior run and marks it superseded, and a name collision is
	// an error the caller retries. Every other submit writes a
	// running row the runner owns.
	//
	// QUB-101: persist the run row BEFORE creating the K8s Job.
	// The previous order (createJob then UpsertRun) was the
	// root cause of silently lost telemetry: the runner could
	// start, post its cost data, and exit before the
	// receiver's UpsertRun had landed. With the new order, by
	// the time the Job exists the parent run row is already
	// committed and the runner's first POST can find it.
	//
	// If the write fails, we abort (caller renders 500). The
	// reasoning is the same as for a failed createJob: the
	// durable side effect is broken, the caller should retry,
	// and creating a Job without a parent row would push the
	// race onto the runner's first telemetry POST.
	//
	// BOOP-21: tenant_id on the run row. The same lookup
	// that drives the priority-class + pause checks feeds the
	// `tenant_id` column on UpsertRun; the usage counters
	// join on it (the v10 idx_runs_tenant_created index).
	// Empty when the tenant cannot be resolved (legacy single-
	// tenant installs), preserving the pre-BOOP-21 row shape.
	if h.store != nil {
		anchorType, anchorRef := intent.anchor()
		run := store.Run{
			ID:             intent.JobName(),
			Owner:          intent.Owner,
			Repo:           intent.Repo,
			PRNumber:       intent.PRNumber,
			AnchorType:     anchorType,
			AnchorRef:      anchorRef,
			CommitSHA:      intent.HeadSHA,
			BaseRef:        intent.BaseRef,
			ReviewNumber:   intent.ReviewNumber,
			Reason:         intent.Reason,
			InstallationID: intent.InstallationID,
			TenantID:       intent.TenantID,
			StartedAt:      time.Now().UTC(),
			ParentRunID:    intent.ParentRunID,
			// BOOP-522: the facet and the attempt the run id
			// hashes. They are the run row's own columns, so a
			// reader can ask what kind of run this was and
			// which attempt of it this is.
			Facet:        store.FacetOrDefault(intent.Profile),
			Attempt:      intent.Attempt,
			StackVector:  intent.StackVectorJSON,
			StackRootKey: store.StackRootKeyFromJSON(intent.StackVectorJSON, intent.Owner, intent.Repo),
		}
		var err error
		run.Status = store.StatusPending
		if intent.LineageRerun {
			// A re-run's row starts pending: the runner owns it
			// from its first POST. When the durable orchestrator is
			// on (BOOP-526), the enqueue path already inserted the
			// lineage row (with status=queued and workflow_id) and
			// marked the prior superseded; upsert here transitions it
			// to pending without triggering a duplicate-name error.
			if h.cfg.OrchestratorDBOS {
				_, err = h.store.UpsertRun(ctx, run)
			} else {
				_, err = h.store.CreateRerun(ctx, run, intent.ParentRunID)
			}
		} else if intent.Isolated {
			// BOOP-551 + #1367: the tenant's concurrency budget and
			// same-stack serialization. Both checks and the write share
			// one transaction under the advisory lock, so two
			// submissions arriving together cannot both take the last
			// free slot or race on the same stack.
			var admitted bool
			var denyReason store.ReserveDenyReason
			admitted, denyReason, err = h.store.ReserveRunWithinBudgetWithReason(ctx, run)
			if err == nil && !admitted {
				reason := waitReasonBudget
				detail := "budget"
				if denyReason == store.ReserveDenyStack {
					reason = waitReasonStack
					detail = "stack"
				}
				queued, qerr := h.queueContendedSubmission(ctx, intent, reason)
				if qerr == nil && queued {
					res.Outcome = outcomeQueued
					res.JobName = intent.JobName()
					res.Detail = detail
					return res, nil
				}
				if qerr != nil {
					err = fmt.Errorf("submission deferred (%s) and could not be parked: %w", detail, qerr)
				} else {
					err = fmt.Errorf("submission deferred (%s) and this submission cannot be parked", detail)
				}
			}
		} else if run.StackRootKey != "" {
			// #1367: serialize same-stack submissions in legacy mode as
			// well so a second member of the same stack is parked rather
			// than racing a moving ancestor even without a repo Lease.
			var admitted bool
			admitted, err = h.store.ReserveRunForStack(ctx, run)
			if err == nil && !admitted {
				queued, qerr := h.queueContendedSubmission(ctx, intent, waitReasonStack)
				if qerr == nil && queued {
					res.Outcome = outcomeQueued
					res.JobName = intent.JobName()
					res.Detail = "stack"
					return res, nil
				}
				if qerr != nil {
					err = fmt.Errorf("stack %s is busy and submission could not be parked: %w", run.StackRootKey, qerr)
				} else {
					err = fmt.Errorf("stack %s is busy and this submission cannot be parked", run.StackRootKey)
				}
			}
		} else {
			// BOOP-QUEUE: the row exists before the Job so the
			// runner's first telemetry POST can find it. It stays
			// pending while the Lease is contended and flips to
			// running only after admission, so a blocked delivery
			// no longer leaves a phantom "running" row.
			_, err = h.store.UpsertRun(ctx, run)
		}
		if err != nil {
			h.logger.Error("upsert run", "delivery", intent.DeliveryID, "job", intent.JobName(), "err", err)
			h.recordSubmissionFailure(submissionFailStore)
			return res, fmt.Errorf("upsert run: %w", err)
		}
	}

	// BOOP-370 / BOOP-368: a retrigger's new run inherits the prior
	// run's passed list, so the stages before the retrigger point
	// stay passed and the cascade has something to cascade from.
	//
	// Only a retrigger inherits. A re-run with no stage is a fresh
	// review, and a fresh review must not carry the prior run's
	// passed list: the runner reads the new run's own state on
	// start, finds a stage a prior run passed, and refuses to
	// review — the re-run would post a failure instead of a review.
	//
	// The copy is fatal. A re-run with no inherited state still
	// runs, but it runs every stage — so an operator who asked for
	// a narrow re-run would silently pay for a full review, and
	// the runner cannot tell an empty copy from "nothing to
	// inherit". Failing the request says so, and the operator can
	// try again.
	if intent.RetriggerStage != "" {
		copied, cerr := h.store.CopyRunStageState(ctx, intent.ParentRunID, intent.JobName())
		if cerr != nil {
			h.logger.Error("rerun stage state copy", "prior", intent.ParentRunID, "new", intent.JobName(), "err", cerr)
			h.recordSubmissionFailure(submissionFailStore)
			return res, fmt.Errorf("copy rerun stage state: %w", cerr)
		}
		if copied > 0 {
			h.logger.Info("rerun stage state copied", "prior", intent.ParentRunID, "new", intent.JobName(), "stages", copied)
		}
	}

	// BOOP-16: serialise per-repo reviews via the BOOP-14
	// Lease. Two concurrent reviews on the same tenant-repo
	// block here; the first one wins, the rest wait for the
	// holder to release. The Lease acquire is the receiver's
	// serialisation guard — it sits between the run row write
	// (which establishes the parent run row) and createJob (which
	// schedules the runner pod). The holder identity is
	// the Job name so the reconciler's release can
	// compare-and-set on it.
	//
	// A missing Lease (errLeaseNotProvisioned) means the repo
	// was onboarded before BOOP-14 landed, or BOOP-14's
	// onboarding Job failed before creating the Lease. In
	// both cases the receiver falls through to createJob
	// with the legacy EmptyDir work volume — the Job runs
	// via the pre-BOOP-14 path until the operator
	// re-onboards. This is a deliberate graceful-degrade;
	// the failure surface (no serialisation) is the
	// pre-BOOP-16 behaviour, so a misconfiguration cannot
	// regress a tenant that was working yesterday.
	//
	// The acquire can block for up to the webhook context's
	// 8s budget (webhookTimeout, handler.go). A held Lease
	// causes a 500 + structured "waiting on lease" log line
	// so GitHub's retry cadence drives the next attempt.
	//
	// BOOP-16 B-1 fix: when the acquire succeeds but
	// createJob fails (or hits the AlreadyExists duplicate
	// race), release the Lease before returning. The
	// reconciler's release path only fires for Jobs that
	// landed in the namespace — a Job that never existed
	// has no terminal state to observe, so without the
	// explicit release the Lease stays held forever and
	// every subsequent review of the repo 500s until an
	// operator runs the manual `kubectl patch lease`
	// recovery from docs/operations.md.
	//
	// A re-run takes no Lease (BOOP-524): it is
	// operator-initiated and may legitimately run while the
	// review it re-runs is still going.
	leaseAcquired := false
	// A crash-retry of the durable workflow re-enters this step with
	// the Lease already held by this Job. AcquireLease renews a Lease
	// held by the same holder and reports success, so "acquired" alone
	// cannot tell a fresh claim from a retry. Read it before acquiring:
	// only a fresh claim may be released when the Job create turns out
	// to be a duplicate. A retry's Job is still running and still owns
	// the repository serialization until its terminal reconcile
	// (PR #1295 TRAP-1).
	leaseAlreadyOurs := false
	if intent.LeaseName != "" {
		if before, getErr := h.kube.CoordinationV1().Leases(h.cfg.TargetNamespace).Get(ctx, intent.LeaseName, metav1.GetOptions{}); getErr == nil &&
			before.Spec.HolderIdentity != nil && *before.Spec.HolderIdentity == intent.JobName() {
			leaseAlreadyOurs = true
		}
		held, err := AcquireLease(ctx, h.kube, h.cfg.TargetNamespace, intent.LeaseName, intent.JobName())
		if err != nil {
			if errors.Is(err, errLeaseNotProvisioned) {
				h.logger.Info("lease not provisioned; falling back to legacy work volume", "delivery", intent.DeliveryID, "lease", intent.LeaseName, "job", intent.JobName())
			} else if errors.Is(err, errLeaseHeld) {
				// Real contention: another holder has the repo's
				// Lease. The delivery is durably parked in
				// pr_pending_reviews and acknowledged with 202 so
				// GitHub stops retrying; the reconciler dispatches
				// one queued PR when the Lease frees.
				//
				// Only a held Lease reaches this branch. A Lease
				// API failure is not contention: nothing holds the
				// Lease, so no terminal Job will ever release it
				// and the parked row would never drain. That
				// failure has to stay a 500 so GitHub retries.
				queued, qerr := h.queueContendedSubmission(ctx, intent, waitReasonLease)
				if qerr == nil && queued {
					res.Outcome = outcomeQueued
					res.JobName = intent.JobName()
					res.Detail = intent.LeaseName
					return res, nil
				}
				// The Lease was held, but the park failed (or the
				// park was a no-op for an explicit re-run): surface
				// the park failure rather than masking it behind the
				// acquire error, and close the pending run row so it
				// does not sit pending forever.
				if qerr != nil {
					h.logger.Warn("waiting on lease failed; queue park failed",
						"delivery", intent.DeliveryID, "lease", intent.LeaseName, "job", intent.JobName(), "err", qerr)
					h.recordSubmissionFailure(submissionFailLease)
					h.closePendingRunIfPending(ctx, intent.JobName(),
						"canceled: submission failed before the Job landed")
					return res, fmt.Errorf("acquire lease: queue parked review: %w", qerr)
				}
				h.logger.Warn("waiting on lease failed", "delivery", intent.DeliveryID, "lease", intent.LeaseName, "job", intent.JobName(), "err", err)
				h.recordSubmissionFailure(submissionFailLease)
				return res, fmt.Errorf("acquire lease: %w", err)
			} else {
				// The Lease API failed, not the Lease being busy.
				// Nothing is holding the repo, so the queue cannot
				// drain this delivery: the reconciler only starts a
				// queued PR after a terminal Job releases the
				// Lease, and no Job exists. Fail loudly and let
				// GitHub retry instead of losing the review.
				//
				// The run row was written pending before the lease
				// check. No Job will ever flip it, so close it
				// rather than leave it pending forever.
				h.closePendingRunIfPending(ctx, intent.JobName(),
					"canceled: submission failed before the Job landed")
				h.logger.Error("lease api error; not queueing", "delivery", intent.DeliveryID, "lease", intent.LeaseName, "job", intent.JobName(), "err", err)
				h.recordSubmissionFailure(submissionFailLease)
				return res, fmt.Errorf("acquire lease: %w", err)
			}
		} else {
			leaseAcquired = true
			h.logger.Info("waiting on lease", "delivery", intent.DeliveryID, "lease", intent.LeaseName, "job", intent.JobName(), "holder", intent.JobName(), "acquired", held != nil && held.Spec.HolderIdentity != nil && *held.Spec.HolderIdentity == intent.JobName())
		}
	}

	// B-1: deferred release runs on every return path from
	// here down, including the createJob error and the
	// duplicate-race return. The success path explicitly
	// clears leaseAcquired before its return so the defer
	// no-ops and the reconciler's terminal-Job pass owns
	// the release (the load-bearing contract: the holder
	// identity = the Job name, and the Lease is released exactly
	// once when the Job lands in a terminal state).
	defer func() {
		if !leaseAcquired {
			return
		}
		// A new ctx is intentional: the webhook's 8s
		// budget has likely elapsed by the time we reach
		// the defer, and the release is best-effort.
		releaseCtx, releaseCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer releaseCancel()
		if _, err := ReleaseLease(releaseCtx, h.kube, h.cfg.TargetNamespace, intent.LeaseName, intent.JobName()); err != nil && !errors.Is(err, errLeaseNotProvisioned) {
			h.logger.Warn("submit-job lease release", "delivery", intent.DeliveryID, "lease", intent.LeaseName, "job", intent.JobName(), "err", err)
		}
	}()

	// BOOP-564: the run's narrowed installation token. Minted here,
	// at the last point before the Job is created — the TTL has to
	// cover the work, not the queue time, so one mint per Job at
	// submission time. The token never rides the spec: the Job mounts
	// a 0400 file from a per-Job Secret the submit path writes right
	// after createJob, and the effective deadline (tenant override
	// included) is capped below the token's one-hour TTL so the
	// credential outlives the work. A failed mint fails the
	// submission: no Job, no unauthenticated runner, GitHub's 5xx
	// retry policy replays the delivery.
	installationToken, mintErr := h.mintJobInstallationToken(ctx, intent.InstallationID, profile, intent.Repo)
	if mintErr != nil {
		h.closePendingRunIfPending(ctx, intent.JobName(),
			"canceled: submission failed before the Job landed")
		h.logger.Error("mint installation token", "delivery", intent.DeliveryID, "job", intent.JobName(), "err", mintErr)
		h.recordSubmissionFailure(submissionFailCredentials)
		return res, mintErr
	}

	created, err := h.createJob(ctx, job)
	if err == nil && h.store != nil && !intent.LineageRerun {
		// BOOP-QUEUE + #1449: admission succeeded. The run was written as
		// pending before the Lease check; flip it to running now that the
		// Job exists. UpdateRunStatus refreshes started_at on this
		// pending->running transition so a run resumed after sitting
		// pending longer than the orphan grace gets a fresh window before
		// the runner's first heartbeat. A failed flip is logged, not
		// fatal: the K8s Job is the durable side effect, and retrying the
		// webhook would only hit the duplicate guard.
		if _, uerr := h.store.UpdateRunStatus(ctx, intent.JobName(), store.StatusRunning, nil, nil, ""); uerr != nil {
			h.logger.Error("mark queued run running", "delivery", intent.DeliveryID, "job", intent.JobName(), "err", uerr)
		}
	}
	if err != nil {
		if isAlreadyExists(err) {
			// Lost a race with another delivery for the same
			// head SHA (between claimJobSlot and createJob).
			// A fresh claim is released so the other delivery's
			// runner pod is not held up (the BOOP-395 B-1 fix).
			// A durable-workflow retry, though, already held this
			// Lease: the Job it names is still running, so keep the
			// Lease held for its terminal reconcile. Releasing it
			// would let a second review onto the same repository
			// while the first is still in flight.
			if leaseAlreadyOurs {
				leaseAcquired = false
			}
			h.logger.Info("duplicate job race", "delivery", intent.DeliveryID, "job", intent.JobName(), "err", err)
			res.Outcome = outcomeDuplicate
			res.Detail = intent.JobName()
			return res, nil
		}
		// BOOP-551: the run row was written pending, and in the
		// isolated mode a pending row IS a budget reservation — the
		// tenant's slot is held by a row that no Job will ever
		// flip to running. Nothing else releases it: the orphan
		// pass only marks running rows, and the delivery's
		// redelivery was already acknowledged. A tenant whose
		// budget is one would lose its only slot to a single
		// transient createJob failure.
		//
		// The row is PARKED, not closed. A closed row is terminal,
		// and a terminal row is read as a duplicate by the next
		// delivery of the same pull request — which would swallow
		// the retry (BOOP-536). Parked is not terminal, so the
		// retry still runs, and a parked row does not hold a
		// budget slot. It also reads as what it is: a review
		// waiting for an event, which is the admin console's
		// "parked" section.
		// The park write gets its own short budget instead of the
		// caller's: the caller's is normally already spent, and a
		// park that failed on a spent context leaves the run row
		// PENDING. In the isolated mode a PENDING row IS the
		// tenant's budget slot, and nothing else releases it - the
		// orphan pass only marks running rows - so a spent park
		// would hold the tenant's only slot for ever.
		parkCtx, cancelPark := context.WithTimeout(context.WithoutCancel(ctx), queueParkTimeout)
		h.parkPendingRunIfPending(parkCtx, intent.JobName(),
			"the Job could not be created; waiting for the delivery to be retried")
		cancelPark()
		h.logger.Error("create job", "delivery", intent.DeliveryID, "job", intent.JobName(), "err", err)
		h.recordSubmissionFailure(submissionFailCreateJob)
		return res, fmt.Errorf("create job: %w", err)
	}

	// BOOP-564: the narrowed installation token rides a per-Job
	// Secret the Job mounts as a 0400 file — the same pointer
	// contract as the BYOK key. Written after the Job so the Secret
	// can carry an ownerReference; a failed write deletes the Job
	// and closes the run row it would have carried — a run flipped
	// to running whose Job was deleted will never produce a terminal
	// update on its own (BOOP-564, adversarial review TRAP-1).
	if err := h.writeGitHubTokenSecretOrRollback(ctx, created, installationToken); err != nil {
		h.logger.Error("create github token secret", "delivery", intent.DeliveryID, "job", intent.JobName(), "err", err)
		h.recordSubmissionFailure(submissionFailSecret)
		h.closeRolledBackRun(ctx, intent.JobName(),
			"canceled: the Job was rolled back after the token Secret write failed")
		return res, err
	}

	// BOOP-293: the tenant's BYOK key rides a per-Job Secret the Job
	// mounts, not a plaintext env Value in the spec. Only when the
	// tenant stored a key; the platform-key mount stays the fallback
	// otherwise, and BOOP_OPENROUTER_API_KEY_PATH in the spec already
	// points at whichever file applies. The write-and-rollback contract
	// is shared with the rerun path (BOOP-294) — writeTenantKeySecretOrRollback.
	if providerBundle.ConfigJSON != "" {
		if err := h.writeTenantProviderSecretOrRollback(ctx, created, providerBundle.ConfigJSON, providerBundle.Key); err != nil {
			h.logger.Error("create tenant provider secret", "delivery", intent.DeliveryID, "job", intent.JobName(), "err", err)
			h.recordSubmissionFailure(submissionFailSecret)
			h.closeRolledBackRun(ctx, intent.JobName(),
				"canceled: the Job was rolled back after the provider Secret write failed")
			return res, err
		}
	}
	if byokKey != "" {
		if err := h.writeTenantKeySecretOrRollback(ctx, created, byokKey); err != nil {
			h.logger.Error("create tenant key secret", "delivery", intent.DeliveryID, "job", intent.JobName(), "err", err)
			h.recordSubmissionFailure(submissionFailSecret)
			h.closeRolledBackRun(ctx, intent.JobName(),
				"canceled: the Job was rolled back after the tenant key Secret write failed")
			return res, err
		}
	}

	h.logger.Info("job created",
		"delivery", intent.DeliveryID,
		"job", intent.JobName(),
		"pr", fmt.Sprintf("%s/%s#%d", intent.Owner, intent.Repo, intent.PRNumber),
		"sha", intent.HeadSHA,
		"previous_head_sha", intent.PreviousHeadSHA,
		"reason", intent.Reason,
		"installation_id", intent.InstallationID,
		"review_number", intent.ReviewNumber,
		"triggered_by", intent.TriggeredBy,
	)
	// BOOP-29: the review is now in flight on the tracked
	// PR. The row exists if the PR webhook ever landed for
	// this tenant (the upsert runs before the review gates
	// in handlePullRequest); a PR reviewed via issue_comment
	// whose webhook predates the table is the missing-row
	// case — logged at Debug, never fatal: the review is
	// already running and the feed catches up on the next
	// PR event.
	if intent.TenantID != "" && h.store != nil {
		if err := h.store.MarkPRReviewStatus(ctx, intent.TenantID, intent.Owner, intent.Repo, intent.PRNumber, store.PRReviewInFlight, intent.JobName()); err != nil {
			h.logger.Debug("mark pr in_flight", "delivery", intent.DeliveryID, "job", intent.JobName(), "tenant", intent.TenantID, "err", err)
		}
		// BOOP-31: stamp the triggered_by_user_id so the
		// tenant UI's "triggered_by" filter joins against
		// a stable identity. ErrUnknownPR is the
		// missing-row case (a PR reviewed via issue_comment
		// whose webhook predates the prs table); the
		// BOOP-31 on-demand review POST is the recovery
		// path that fills it in. Logged at Debug, never
		// fatal: the review is already running.
		if intent.CohortUserID != 0 {
			if err := h.store.MarkPRTriggeredBy(ctx, intent.TenantID, intent.Owner, intent.Repo, intent.PRNumber, intent.CohortUserID, intent.TriggeredBy); err != nil {
				h.logger.Debug("mark pr triggered_by", "delivery", intent.DeliveryID, "job", intent.JobName(), "tenant", intent.TenantID, "user", intent.CohortUserID, "err", err)
			}
		}
	}
	// B-1: success path owns the release via the reconciler's
	// terminal-Job pass. Clear leaseAcquired so the defer
	// no-ops; the Lease stays held until the runner pod
	// finishes (or the receiver crashes — see the runbook
	// recovery in docs/operations.md).
	leaseAcquired = false
	res.Outcome = outcomeAccepted
	// QUB-99: success means the durable side effect (K8s Job)
	// is in flight. The caller may now run user-visible side
	// effects (👀 reaction on issue_comment).
	return res, nil
}
