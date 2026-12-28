package webhook

// BOOP-QUEUE: interim durable submission queue.
//
// The per-repo Lease serialises reviews because every Job of a repo
// shares one working tree. Before this file, losing that race returned
// 500 and GitHub's redelivery fought for the Lease on every release:
// a burst of PRs drained one at a time over hours. The blocked
// submission is now parked in pr_pending_reviews (the table BOOP-303
// already uses for coalesced pushes) and acknowledged with 202. A
// reconciler pass starts one queued PR when the repo's Lease frees.
//
// The queue is deliberately narrow: one row per PR, newest head wins,
// and the drain resolves the PR's current head from GitHub before it
// submits, so a superseded SHA is never reviewed. Explicit re-reviews
// and dashboard retries keep the old 500 path because their -r{N} and
// parent-run identity cannot survive the PR-keyed queue.

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	batchv1 "k8s.io/api/batch/v1"

	"github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// waitReason names the admission control that held a review.
//
// The vocabulary is two words on purpose: an operator greps
// `waiting_on=lease` and `waiting_on=budget` to see which admission
// control held a review. The Lease's own name rides beside the word
// rather than in place of it.
//
// The TYPE is what makes the vocabulary enforced: the parameter is a
// waitReason, so a call site that passes a plain string does not
// compile. The vocabulary had already drifted once, when the lease
// site passed the Lease's object name where the word was promised.
type waitReason string

const (
	// waitReasonLease names the repository's Lease.
	waitReasonLease waitReason = "lease"
	// waitReasonBudget names the tenant's concurrency budget.
	waitReasonBudget waitReason = "budget"
	// waitReasonStack names same-stack serialization (#1367).
	waitReasonStack waitReason = "stack"
)

// queueParkTimeout is the budget for the durable park write: the
// presence read and the upsert that records the queued head. It is
// short because the write is a single row, and it exists because
// the caller's own budget is normally already spent.
const queueParkTimeout = 5 * time.Second

// queueHeadFetchTimeout bounds ONE GitHub read of a queued pull
// request's current head.
//
// The drain runs on the reconciler's tick context, which every
// tenant's drain shares. Without a bound of its own, one hung
// GitHub call would consume the rest of the tick and delay every
// other tenant's queued work - and the tick's interval only resets
// once the tick returns.
//
// Three seconds is long enough for a healthy read and short enough
// that three of them cannot eat a thirty second tick.
const queueHeadFetchTimeout = 3 * time.Second

// queueTenantDrainBudget bounds ONE tenant's drain: the head reads
// it makes while walking the tenant's queue.
//
// The tenant drain walks the tenant's whole queue, and a head it
// cannot read does not stop the walk - it is skipped, so one dead
// head cannot starve the queue behind it. That skip is what makes
// the walk's cost proportional to the number of UNREADABLE heads,
// and those reads are serial remote calls. Without a budget, a
// tenant with a queue of dead heads would spend the tick on them,
// every tick, forever.
//
// It does NOT bound the submission the drain starts. A submission
// that is abandoned half way through leaves a run row with no Job,
// and a run row with no Job holds the tenant's budget slot for ever.
// So the submission runs on the tick's own context, and this budget
// covers the reads around it.
//
// Five seconds is long enough for a healthy drain to start its one
// review. The tick's own budget (queueTickDrainBudget) is what
// keeps the drain off the tick.
const queueTenantDrainBudget = 5 * time.Second

// queueTickDrainBudget bounds the tenant drain for ONE reconciler
// tick, across every tenant.
//
// The per-tenant budget bounds one tenant's walk. On its own it is
// not a bound on the tick: six tenants at five seconds each is the
// whole thirty second tick, and the tenants after that would run
// against an expired context.
//
// The tick's own budget is what makes the loop's cost predictable:
// the drain spends what is left of it and stops, so the reconciler
// keeps the rest of the tick for the work that is not the drain.
const queueTickDrainBudget = 20 * time.Second

// queueContendedSubmission parks a submission that could not start
// now. It returns true only when the work is durably queued (or was
// already queued at this head), so the caller can ack instead of 500.
// A failed presence read is unknown, not empty: returning the error
// keeps the old 500 surface rather than writing through it and moving
// a pending head backwards.
//
// reason names what the submission was waiting for, in words:
// waitReasonLease for the repository's Lease, waitReasonBudget for
// the tenant's concurrency budget. It rides the log line, so an
// operator reading it can tell which admission control held the
// review without parsing an object name. The Lease's own name rides
// the log line beside it.
func (h *Handler) queueContendedSubmission(ctx context.Context, intent ReviewIntent, reason waitReason) (bool, error) {
	// An explicit re-run is never queued: it names its own run and its
	// identity is the prior run's, so parking it under a PR key would
	// lose the lineage.
	if h.store == nil || intent.ExplicitRerun || intent.ParentRunID != "" {
		return false, nil
	}
	// The Lease wait is what spends the webhook's budget: the
	// acquire gives up when the context expires, which is why the
	// submission is being parked at all. Parking is the receiver's
	// commitment to run the review, so the write gets its own short
	// budget instead of inheriting one that has already run out.
	//
	// Without this the durable write fails with the expired context
	// and the delivery falls back to the 500 the queue exists to
	// remove. The lease release below this point already works the
	// same way, for the same reason.
	parkCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), queueParkTimeout)
	defer cancel()
	read, available := h.pendingReviewRead()
	if available {
		existing, err := read.GetPendingReview(parkCtx, intent.Owner, intent.Repo, intent.PRNumber)
		switch {
		case err == nil && existing.HeadSHA != "":
			// Same head already parked: keep its original place in
			// the queue. A different head is a newer observation
			// than this submission (the webhook path resolves the
			// current head before submitting), so never overwrite
			// it with an older redelivery.
			h.logger.Info("submission already queued on lease contention",
				"delivery", intent.DeliveryID, "pr", fmt.Sprintf("%s/%s#%d", intent.Owner, intent.Repo, intent.PRNumber),
				"pending_sha", existing.HeadSHA, "event_sha", intent.HeadSHA)
			return true, nil
		case err != nil && !errors.Is(err, store.ErrUnknownPendingReview):
			h.logger.Warn("queue: pending-head read failed", "delivery", intent.DeliveryID, "err", err)
			return false, err
		}
	}
	pendingReason := ""
	if intent.Reason == ancestorSynchronizeReason {
		pendingReason = ancestorSynchronizeReason
	}
	if err := h.store.UpsertPendingReview(parkCtx, store.PendingReview{
		TenantID:          intent.TenantID,
		Owner:             intent.Owner,
		Repo:              intent.Repo,
		PRNumber:          intent.PRNumber,
		HeadSHA:           intent.HeadSHA,
		BaseRef:           intent.BaseRef,
		InstallationID:    intent.InstallationID,
		AncestorDeltaJSON: intent.StackAncestorDeltaJSON,
		Reason:            pendingReason,
	}); err != nil {
		h.logger.Warn("queue: record pending head", "delivery", intent.DeliveryID, "err", err)
		return false, err
	}
	attrs := []any{
		"delivery", intent.DeliveryID,
		"waiting_on", reason,
		"job", intent.JobName(),
		"pr", fmt.Sprintf("%s/%s#%d", intent.Owner, intent.Repo, intent.PRNumber),
		"sha", intent.HeadSHA,
	}
	if intent.LeaseName != "" {
		attrs = append(attrs, "lease", intent.LeaseName)
	}
	h.logger.Info("queued review", attrs...)
	return true, nil
}

// parkedRunCloser resolves the store the parked-run close writes
// through. Production leaves the override nil.
//
// The nil store is checked BEFORE the interface is built: a typed
// nil pointer in a non-nil interface passes the `closer == nil`
// check at the call site, and the call then dereferences it.
func (h *Handler) parkedRunCloser() parkedRunCloser {
	if h.parkedRunCloserOverride != nil {
		return h.parkedRunCloserOverride
	}
	if h.store == nil {
		return nil
	}
	return h.store
}

// closePendingRunIfPending closes a run row, but only if it is still
// pending. It returns true when the row was canceled. Used when a
// submission wrote a pending row and then could not proceed: the row
// would otherwise sit pending for the tenant's whole retention window.
// A run in any other state is left alone — it reached a terminal state
// and rewriting it as canceled would clobber a real outcome.
func (h *Handler) closePendingRunIfPending(ctx context.Context, runID, reason string) bool {
	closed, err := h.closePendingRunIfPendingErr(ctx, runID, reason)
	if err != nil {
		h.logger.Warn("queue: close pending run", "run", runID, "err", err)
	}
	return closed
}

// closePendingRunIfPendingErr is closePendingRunIfPending with the
// store's failure REPORTED. It returns true when the row was
// canceled.
//
// The two callers want different things from the same close. Most of
// them only need to know whether the row was closed. The drain needs
// to know whether the close FAILED, because it deletes the queued row
// afterwards: a close that failed must leave the row queued, so the
// next tick tries again.
func (h *Handler) closePendingRunIfPendingErr(ctx context.Context, runID, reason string) (bool, error) {
	closer := h.parkedRunCloser()
	if closer == nil {
		return false, nil
	}
	run, err := closer.GetRun(ctx, runID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			// The row is gone: nothing to close.
			return false, nil
		}
		return false, fmt.Errorf("queue: read run to close: %w", err)
	}
	if run.Status != store.StatusPending {
		return false, nil
	}
	now := time.Now().UTC()
	if _, err := closer.UpdateRunStatus(ctx, runID, store.StatusCanceled, &now, nil, reason); err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			return false, nil
		}
		return false, fmt.Errorf("queue: close pending run: %w", err)
	}
	return true, nil
}

// parkPendingRunIfPending parks a run row, but only if it is still
// pending.
//
// Parking releases the tenant's concurrency budget without ending the
// run: a parked row is not terminal, so the next delivery of the same
// pull request is not read as a duplicate and still runs (BOOP-536),
// and a parked row does not hold a budget slot.
//
// Those two properties are why the failed reservation is parked rather
// than closed. A closed row is terminal, and a terminal row swallows
// the retry; a pending row holds the slot, and a slot held by a row
// whose Job will never exist is a slot the tenant never gets back.
//
// It returns true when the row was parked.
func (h *Handler) parkPendingRunIfPending(ctx context.Context, runID, reason string) bool {
	closer := h.parkedRunCloser()
	if closer == nil {
		return false
	}
	run, err := closer.GetRun(ctx, runID)
	if err != nil {
		if !errors.Is(err, store.ErrUnknownRun) {
			h.logger.Warn("queue: read run to park", "run", runID, "err", err)
		}
		return false
	}
	if run.Status != store.StatusPending {
		return false
	}
	if _, err := closer.UpdateRunStatus(ctx, runID, store.StatusParked, nil, nil, reason); err != nil {
		if !errors.Is(err, store.ErrUnknownRun) {
			h.logger.Warn("queue: park run", "run", runID, "err", err)
		}
		return false
	}
	return true
}

// closeRolledBackRun closes a run row that a rollback orphaned: the
// Job was created, the row flipped to running, and then the Secret
// write the Job needs failed — so the Job is deleted and nothing
// will ever produce a terminal update for the row. The run is closed
// as canceled with the reason, never clobbering a terminal row.
//
// A lineage rerun's row is not flipped to running (submitJobCore
// skips the flip for reruns), so for reruns the pending branch of
// closePendingRunIfPending would do; this helper handles both the
// running rows regular submissions flip and the pending ones reruns
// keep, and nothing else.
func (h *Handler) closeRolledBackRun(ctx context.Context, runID, reason string) bool {
	if h.store == nil {
		return false
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		if !errors.Is(err, store.ErrUnknownRun) {
			h.logger.Warn("rollback: read run to close", "run", runID, "err", err)
		}
		return false
	}
	if run.Status != store.StatusPending && run.Status != store.StatusRunning {
		return false
	}
	now := time.Now().UTC()
	if _, err := h.store.UpdateRunStatus(ctx, runID, store.StatusCanceled, &now, nil, reason); err != nil {
		if !errors.Is(err, store.ErrUnknownRun) {
			h.logger.Warn("rollback: close run", "run", runID, "err", err)
		}
		return false
	}
	return true
}

// closeSupersededParkedRun closes the run row of a parked
// submission whose pull request moved to a new head before the
// drain started it.
//
// The parked submission was acknowledged, so it already has a run
// row, written pending. When the head moves, the drain reviews the
// new head instead, and the old row names a SHA nothing will ever
// review. Left alone it reads as pending for the tenant's whole
// retention window, which is a review that never ran and never
// ends.
//
// The row is closed with the repo's existing vocabulary: the status
// becomes canceled, the error says why, and the lineage pointer
// names the run that replaced it.
func (h *Handler) closeSupersededParkedRun(ctx context.Context, tenantID, owner, repo string, prNumber int, parkedSHA, newRunID string) error {
	closer := h.parkedRunCloser()
	if closer == nil {
		return nil
	}
	priorID := store.BuildJobName(reviewIdentity(tenantID, owner, repo, prNumber, parkedSHA, 0))
	closed, err := h.closePendingRunIfPendingErr(ctx, priorID,
		"canceled: the pull request moved to a newer head before the queued review started")
	if err != nil {
		return err
	}
	if !closed {
		// Not pending (terminal, or already gone): nothing to
		// close, and linking a completed run is misleading.
		return nil
	}
	if err := closer.SetSupersededBy(ctx, priorID, newRunID); err != nil && !errors.Is(err, store.ErrUnknownRun) {
		h.logger.Warn("queue: link superseded parked run", "owner", owner, "repo", repo, "pr", prNumber, "run", priorID, "superseded_by", newRunID, "err", err)
	}
	h.logger.Info("closed superseded parked run",
		"owner", owner, "repo", repo, "pr", prNumber, "run", priorID,
		"parked_sha", parkedSHA, "superseded_by", newRunID)
	return nil
}

// queuedSubmitArgs builds the submit arguments for a queued review
// from the pull request's current state.
//
// Both drains use it: the per-repo drain of the shared mode and the
// per-tenant drain of the isolated mode. The pull request's title,
// body, default branch and author are not decoration — the title and
// the body become the Job's PR_TITLE and PR_BODY, which the runner
// reads as prompt inputs, and the default branch and the reviewed
// author feed the stack plan. A drain that omitted them would review
// the pull request with an empty prompt context.
//
// The title and the body are pinned by the drain's own test. The
// default branch and the author are the stack plan's inputs, and the
// stack plan's tests cover that leg: it only resolves when the
// tenant's stack-plan flag is on, which the drain's test does not
// turn on.
//
// The two drains used to build their arguments separately, and they
// drifted: the tenant drain left all four empty, so every review it
// started ran without the pull request's title, body, default branch
// or author. One builder is the fix.
func queuedSubmitArgs(p store.PendingReview, current *github.PullRequest) submitJobArgs {
	// The head is the pull request's CURRENT head, not the head the
	// row was parked with: the row's head may have moved. The base
	// is the pull request's own base ref when it has one, and the
	// parked row's base otherwise.
	head := current.HeadSHA
	base := p.BaseRef
	if current.BaseRef != "" {
		base = current.BaseRef
	}
	reason := "pull_request.queued"
	if p.Reason != "" {
		reason = p.Reason
	}
	return submitJobArgs{
		delivery:               fmt.Sprintf("queued-%s-%d", p.HeadSHA, p.PRNumber),
		eventType:              eventPullRequest,
		owner:                  p.Owner,
		repo:                   p.Repo,
		number:                 p.PRNumber,
		headSHA:                head,
		baseRef:                base,
		defaultBranch:          current.DefaultBranch,
		prTitle:                current.Title,
		prBody:                 current.Body,
		prAuthorLogin:          current.AuthorLogin,
		stackAncestorDeltaJSON: p.AncestorDeltaJSON,
		reason:                 reason,
		triggeredBy:            "BoopPr (queued)",
		installationID:         p.InstallationID,
		verifiedTenantID:       p.TenantID,
		// #462: the drain fetched the pull request's current
		// head, so it carries that fetch's visibility answer
		// — and requires one, failing the Free gate closed
		// (the queued head survives for the next tick) when
		// the fetch did not carry base.repo.private.
		repoVisibility:        repoVisibilityFromPrivatePtr(current.RepoPrivate),
		requireRepoVisibility: true,
	}
}

// drainRowResult is what one queued row did to the walk.
type drainRowResult int

const (
	// drainRowHandled: the row was dispatched, re-parked, rate-limited
	// or refused. The walk stops: one queued review per tenant per
	// tick is the shape of both drains.
	drainRowHandled drainRowResult = iota
	// drainRowDropped: the pull request is gone and the row was
	// dropped with it. The walk moves on.
	drainRowDropped
	// drainRowUnreadable: the head could not be read now and the row
	// survives for a later tick. Whether the walk moves on is the
	// caller's policy.
	drainRowUnreadable
	// drainRowStackBusy: another member of the same stack is already in
	// flight; the row stays queued while independent PRs may proceed.
	drainRowStackBusy
)

// drainMaxConsecutiveSkips bounds how many rows in a row the tenant
// drain may skip.
//
// The time budgets bound the walk's CLOCK, not its CALL COUNT: a
// queue of heads that fail fast is walked in full on every tick, and
// every one of those reads spends the installation's rate budget
// against an API that is already refusing it - and competes with
// live submissions' reads. The cap bounds the calls the same way the
// budgets bound the time.
//
// A healthy queue skips nothing, so the cap costs a healthy tenant
// nothing.
const drainMaxConsecutiveSkips = 5

// drainPolicy is how one queued row is handled.
//
// The two drains share the row contract: the bounded head read, the
// gone-pull-request drop, the submission and the four-outcome
// reconcile. They drifted once - the tenant drain dispatched with an
// empty title, body, branch and author - and had to be fixed in
// both, so the contract has one home now.
//
// The policy carries the three places where the drains deliberately
// differ.
type drainPolicy struct {
	// readCtx bounds the head read. The tenant drain passes its own
	// budget context; the shared mode's drain passes the tick's.
	//
	// The read is the ONLY thing this budget covers. The
	// submission and the store writes run on submitCtx, which is
	// never the read's short budget: a submission abandoned half
	// way leaves a run row that holds the tenant's slot for ever.
	readCtx context.Context
	// submitCtx carries the submission and every store write the
	// row's outcome needs.
	submitCtx context.Context
	// tenant names the tenant in the log lines. Empty for the shared
	// mode's per-repo drain.
	tenant string
}

// drainQueuedRow runs one queued row through the dispatch contract:
// read the pull request's current head, submit the review, and
// reconcile the outcome.
//
// It reports what the row did to the walk.
func (h *Handler) drainQueuedRow(p store.PendingReview, policy drainPolicy) drainRowResult {
	client := h.ghClient.ClientFor(p.InstallationID)
	fetchCtx, cancel := context.WithTimeout(policy.readCtx, queueHeadFetchTimeout)
	current, err := client.FetchPullRequest(fetchCtx, p.Owner, p.Repo, p.PRNumber)
	cancel()
	if err != nil || current == nil || current.HeadSHA == "" {
		if github.IsNotFound(err) {
			// The pull request is gone: GitHub answered 404, so it
			// is no longer visible to this installation and it can
			// never be reviewed. The row is dropped.
			//
			// A row that stayed would sit at the front of the queue
			// for ever: the walk skips it, but it is re-read every
			// tick, and a growing dead prefix spends the queue's
			// budget before the walk reaches the live rows behind
			// it.
			h.logger.Warn("queue: the pull request is gone; dropping the queued head",
				"tenant", policy.tenant, "owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber)
			if delErr := h.store.DeletePendingReview(policy.submitCtx, p.Owner, p.Repo, p.PRNumber, p.HeadSHA); delErr != nil {
				h.logger.Warn("queue: drop the queued head of a deleted pull request",
					"owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber, "err", delErr)
			}
			return drainRowDropped
		}
		// Fail closed: a stale head is worse than a late review. The
		// row survives for the next release or tick.
		h.logger.Warn("queue: current-head read failed; keeping queued head",
			"tenant", policy.tenant, "owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber, "err", err)
		return drainRowUnreadable
	}
	// The review number is not computed here. The submit path
	// resolves it from the coordinate, so the queued dispatch and
	// the webhook path agree on one number.
	res, err := h.submitJobCore(policy.submitCtx, queuedSubmitArgs(p, current))
	if err != nil {
		h.logger.Warn("queue: dispatch failed",
			"tenant", policy.tenant, "owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber, "err", err)
		return drainRowHandled
	}
	switch res.Outcome {
	case outcomeAccepted, outcomeDuplicate:
		// The parked submission already had a run row, written when
		// the delivery was acknowledged. When the pull request's
		// head moved in the meantime, that row belongs to a SHA
		// nothing will ever review - and in the isolated mode a
		// PENDING row holds the tenant's budget slot, so a row left
		// pending holds the slot for ever. Close it and point it at
		// the run that replaced it.
		//
		// The close comes BEFORE the delete. A close that failed
		// must leave the queued row behind, so the next tick tries
		// again: a parked run left PENDING holds the tenant's
		// budget slot for ever, and nothing else revisits a queued
		// row whose coordinate is gone.
		if current.HeadSHA != p.HeadSHA {
			if err := h.closeSupersededParkedRun(policy.submitCtx, p.TenantID, p.Owner, p.Repo, p.PRNumber, p.HeadSHA, res.JobName); err != nil {
				h.logger.Warn("queue: close superseded parked run failed; keeping the queued head",
					"owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber, "err", err)
				return drainRowHandled
			}
		}
		// Head-guarded: a push that replaced this row during the
		// submit survives for the next drain. Under BOOP_ORCHESTRATOR_DBOS,
		// workflow.Runner.reconcile owns clearing pr_pending_reviews after
		// the Job exists and finishes.
		if !h.cfg.OrchestratorDBOS {
			if err := h.store.DeletePendingReview(policy.submitCtx, p.Owner, p.Repo, p.PRNumber, p.HeadSHA); err != nil {
				h.logger.Warn("queue: clear dispatched head", "owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber, "err", err)
			}
		}
		h.logger.Info("dispatched queued review",
			"tenant", policy.tenant, "owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber,
			"job", res.JobName, "queued_sha", p.HeadSHA, "sha", current.HeadSHA)
		return drainRowHandled
	case outcomeQueued:
		if res.Detail == "stack" {
			h.logger.Info("queued review re-parked; another member of the same stack is in flight",
				"tenant", policy.tenant, "owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber)
			return drainRowStackBusy
		}
		// Another review took the last slot inside the submit.
		// submitJobCore re-parked the head; keep it.
		h.logger.Info("queued review re-parked; the tenant is at its budget or the repo's Lease is held",
			"tenant", policy.tenant, "owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber)
		return drainRowHandled
	case outcomeRateLimited:
		h.logger.Info("queued review rate-limited; keeping head",
			"tenant", policy.tenant, "owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber, "reason", res.ResetReason)
		return drainRowHandled
	case outcomeRefused:
		// A policy refusal cannot succeed on retry.
		h.logger.Warn("queued review refused; dropping head",
			"tenant", policy.tenant, "owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber, "reason", res.ResetReason)
		if err := h.store.DeletePendingReview(policy.submitCtx, p.Owner, p.Repo, p.PRNumber, p.HeadSHA); err != nil {
			h.logger.Warn("queue: clear refused head", "owner", p.Owner, "repo", p.Repo, "pr", p.PRNumber, "err", err)
		}
		return drainRowHandled
	}
	return drainRowHandled
}

// drainQueuedReviewForTenant starts at most one queued PR for a
// tenant whose concurrency budget has a free slot.
//
// The budget is a property of the tenant, so the work that waits for
// a slot is the tenant's work across all of its repositories — not
// one repository's. The drain runs when a run of that tenant reaches
// a terminal state, and it starts one review: a burst must not turn
// into N concurrent Jobs against a tenant that bought N slots and is
// already using them.
//
// A PR with a live Job is skipped: that review already holds a slot,
// and the coalesced dispatch owns that PR's follow-up.
func (h *Handler) drainQueuedReviewForTenant(ctx context.Context, tenantID string, activePRs map[string]bool, drainBudget time.Duration) {
	if h.store == nil || h.kube == nil || h.ghClient == nil || tenantID == "" {
		return
	}
	// The tenant's queued work, its budget and its active runs come
	// from ONE read. They were three round trips, once per queued
	// tenant per tick, on the reconciler's tick context.
	state, err := h.store.GetTenantQueueState(ctx, tenantID)
	if err != nil {
		if errors.Is(err, store.ErrUnknownTenant) {
			// The tenant is gone. Its queued rows outlive it - the
			// queue table has no foreign key on the tenant - and
			// nothing else revisits them: the drain reads the
			// tenant's own row, and that row is what is missing. So
			// the drain drops them.
			h.logger.Warn("queue: the tenant is gone; dropping its queued heads", "tenant", tenantID)
			if delErr := h.store.DeletePendingReviewsForTenant(ctx, tenantID); delErr != nil {
				h.logger.Warn("queue: drop the queued heads of a deleted tenant", "tenant", tenantID, "err", delErr)
			}
			return
		}
		h.logger.Warn("queue: tenant queue state", "tenant", tenantID, "err", err)
		return
	}
	if len(state.Pending) == 0 {
		return
	}
	pending := state.Pending
	active := state.ActiveRuns
	budget := state.Budget
	// A tenant with no limit still has a queue to walk. A row parked
	// under a finite limit stays queued after the column is raised to
	// unlimited, and nothing else revisits a queued row whose
	// coordinate is gone: the acknowledged review would be never
	// started and never cleaned. The walk starts one review, exactly
	// as it does under a limit.
	unlimited := budget == store.BudgetUnlimited
	// The tenant's drain gets its own budget. The walk below can
	// make several remote reads - one per head it cannot read -
	// and they are serial. Without a budget, a tenant with a queue
	// of unreadable heads would spend the reconciler's tick on them
	// and every other tenant's drain would then run against an
	// expired context.
	drainCtx, cancelDrain := context.WithTimeout(ctx, drainBudget)
	defer cancelDrain()
	skips := 0
	for _, p := range pending {
		if !unlimited && active >= budget {
			return
		}
		if drainCtx.Err() != nil {
			// This tenant's budget is spent. The rest of its queue
			// waits for the next tick.
			h.logger.Debug("queue: tenant drain budget spent", "tenant", tenantID)
			return
		}
		if activePRs[reviewPRCoordinate(p.Owner, p.Repo, p.PRNumber)] {
			continue
		}
		// The head read gets its own short budget inside the
		// tenant's budget.
		switch h.drainQueuedRow(p, drainPolicy{
			readCtx: drainCtx,
			// The submission and the store writes run on the
			// reconciler's tick context, NOT on the tenant's drain
			// budget: a submission abandoned half way would leave a
			// run row holding the tenant's slot for ever.
			submitCtx: ctx,
			tenant:    tenantID,
		}) {
		case drainRowHandled:
			return
		case drainRowDropped, drainRowUnreadable, drainRowStackBusy:
			// The tenant drain's queue is a tenant's, so a head
			// that cannot be read must not sit at the front of it
			// and starve every pull request behind it: the walk
			// moves on. The cap on consecutive skips is what stops
			// it from walking a queue of dead heads in full on
			// every tick.
			skips++
			if skips >= drainMaxConsecutiveSkips {
				h.logger.Debug("queue: tenant drain skipped too many rows in a row",
					"tenant", tenantID, "skips", skips)
				return
			}
		}
	}
}

// drainQueuedReviewForRepo starts at most one queued PR for a repo
// whose Lease just freed. It is called from the reconciler's
// terminal-Job pass after every terminal Lease release in the tick,
// and only when no Job for the repo is active.
//
// The PR whose terminal Job we are processing is left to the
// BOOP-303 coalesced-head dispatch: that path has the runner's
// latest_head_sha observation, which this one does not. A PR with a
// live Job is skipped too. Starting one per tick is intentional: a
// burst must not turn into N concurrent Jobs against one checkout.
func (h *Handler) drainQueuedReviewForRepo(ctx context.Context, job *batchv1.Job, owner, repo string, activePRs map[string]bool) {
	if job == nil {
		return
	}
	settledPR := 0
	if n, err := strconv.Atoi(job.Labels["pr-number"]); err == nil && n > 0 {
		settledPR = n
	}
	h.drainQueuedReviewForRepoExcluding(ctx, owner, repo, settledPR, activePRs)
}

// drainQueuedReviewForRepoExcluding starts at most one queued PR for
// a repo whose Lease just freed, skipping excludePR (when > 0) and
// any PR in activePRs. Used both by the terminal-Job pass (excluding
// the settled PR) and by cancel / orphaned-Lease releases (#1447,
// where no terminal Job exists to run coalesced-head dispatch).
func (h *Handler) drainQueuedReviewForRepoExcluding(ctx context.Context, owner, repo string, excludePR int, activePRs map[string]bool) {
	if h.store == nil || h.kube == nil || h.ghClient == nil || owner == "" || repo == "" {
		return
	}
	pending, err := h.store.ListPendingReviewsForRepo(ctx, owner, repo)
	if err != nil {
		h.logger.Warn("queue: list pending reviews", "owner", owner, "repo", repo, "err", err)
		return
	}
	for _, p := range pending {
		if (excludePR > 0 && p.PRNumber == excludePR) || activePRs[reviewPRCoordinate(owner, repo, p.PRNumber)] {
			continue
		}
		// The head read is bounded, for the same reason the tenant
		// drain bounds its own: the read runs on the reconciler's
		// tick context, and a hung call would hold the tick.
		switch h.drainQueuedRow(p, drainPolicy{
			readCtx:   ctx,
			submitCtx: ctx,
		}) {
		case drainRowHandled:
			return
		case drainRowUnreadable, drainRowStackBusy:
			// The shared mode's queue is one repository's, and the
			// per-repo Lease that will free it is the next drain's
			// business: an unreadable head STOPS this walk. (The
			// tenant drain's queue is a tenant's, so there the walk
			// moves on instead.)
			return
		case drainRowDropped:
			// The pull request is gone and its row is dropped; the
			// walk moves on to the next queued pull request.
		}
	}
}
