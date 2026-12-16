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

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// queueParkTimeout is the budget for the durable park write: the
// presence read and the upsert that records the queued head. It is
// short because the write is a single row, and it exists because
// the caller's own budget is normally already spent.
const queueParkTimeout = 5 * time.Second

// queueContendedSubmission parks a submission whose Lease acquire
// failed. It returns true only when the work is durably queued (or was
// already queued at this head), so the caller can ack instead of 500.
// A failed presence read is unknown, not empty: returning the error
// keeps the old 500 surface rather than writing through it and moving
// a pending head backwards.
func (h *Handler) queueContendedSubmission(ctx context.Context, intent ReviewIntent, tenantID, leaseName string) (bool, error) {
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
	if err := h.store.UpsertPendingReview(parkCtx, store.PendingReview{
		TenantID:       tenantID,
		Owner:          intent.Owner,
		Repo:           intent.Repo,
		PRNumber:       intent.PRNumber,
		HeadSHA:        intent.HeadSHA,
		BaseRef:        intent.BaseRef,
		InstallationID: intent.InstallationID,
	}); err != nil {
		h.logger.Warn("queue: record pending head", "delivery", intent.DeliveryID, "err", err)
		return false, err
	}
	h.logger.Info("queued review on lease contention",
		"delivery", intent.DeliveryID, "lease", leaseName, "job", intent.JobName(),
		"pr", fmt.Sprintf("%s/%s#%d", intent.Owner, intent.Repo, intent.PRNumber), "sha", intent.HeadSHA)
	return true, nil
}

// closePendingRunIfPending closes a run row, but only if it is still
// pending. It returns true when the row was canceled. Used when a
// submission wrote a pending row and then could not proceed: the row
// would otherwise sit pending for the tenant's whole retention window.
// A run in any other state is left alone — it reached a terminal state
// and rewriting it as canceled would clobber a real outcome.
func (h *Handler) closePendingRunIfPending(ctx context.Context, runID, reason string) bool {
	if h.store == nil {
		return false
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		if !errors.Is(err, store.ErrUnknownRun) {
			h.logger.Warn("queue: read run to close", "run", runID, "err", err)
		}
		return false
	}
	if run.Status != store.StatusPending {
		return false
	}
	now := time.Now().UTC()
	if _, err := h.store.UpdateRunStatus(ctx, runID, store.StatusCanceled, &now, nil, reason); err != nil {
		if !errors.Is(err, store.ErrUnknownRun) {
			h.logger.Warn("queue: close pending run", "run", runID, "err", err)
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
func (h *Handler) closeSupersededParkedRun(ctx context.Context, tenantID, owner, repo string, prNumber int, parkedSHA, newRunID string) {
	if h.store == nil {
		return
	}
	priorID := store.BuildJobName(reviewIdentity(tenantID, owner, repo, prNumber, parkedSHA, 0))
	if !h.closePendingRunIfPending(ctx, priorID,
		"canceled: the pull request moved to a newer head before the queued review started") {
		// Not pending (terminal, or already gone): nothing to
		// close, and linking a completed run is misleading.
		return
	}
	if err := h.store.SetSupersededBy(ctx, priorID, newRunID); err != nil && !errors.Is(err, store.ErrUnknownRun) {
		h.logger.Warn("queue: link superseded parked run", "owner", owner, "repo", repo, "pr", prNumber, "run", priorID, "superseded_by", newRunID, "err", err)
	}
	h.logger.Info("closed superseded parked run",
		"owner", owner, "repo", repo, "pr", prNumber, "run", priorID,
		"parked_sha", parkedSHA, "superseded_by", newRunID)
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
	if h.store == nil || h.kube == nil || h.ghClient == nil || job == nil {
		return
	}
	pending, err := h.store.ListPendingReviewsForRepo(ctx, owner, repo)
	if err != nil {
		h.logger.Warn("queue: list pending reviews", "owner", owner, "repo", repo, "err", err)
		return
	}
	settledPR := 0
	if n, err := strconv.Atoi(job.Labels["pr-number"]); err == nil && n > 0 {
		settledPR = n
	}
	for _, p := range pending {
		if p.PRNumber == settledPR || activePRs[reviewPRCoordinate(owner, repo, p.PRNumber)] {
			continue
		}
		client := h.ghClient.ClientFor(p.InstallationID)
		current, err := client.FetchPullRequest(ctx, owner, repo, p.PRNumber)
		if err != nil || current == nil || current.HeadSHA == "" {
			// Fail closed: a stale head is worse than a late
			// review. The row survives for the next release or tick.
			h.logger.Warn("queue: current-head read failed; keeping queued head",
				"owner", owner, "repo", repo, "pr", p.PRNumber, "err", err)
			return
		}
		head, base := current.HeadSHA, p.BaseRef
		if current.BaseRef != "" {
			base = current.BaseRef
		}
		// The review number is not computed here. The submit path
		// resolves it from the coordinate, so the queued dispatch and
		// the webhook path agree on one number.
		stackPlanJSON := h.resolveStackPlanJSON(ctx, client, p.TenantID, owner, repo, current.DefaultBranch, base, current.AuthorLogin)
		res, err := h.submitJobCore(ctx, submitJobArgs{
			delivery:         fmt.Sprintf("queued-%s-%d", p.HeadSHA, p.PRNumber),
			owner:            owner,
			repo:             repo,
			number:           p.PRNumber,
			headSHA:          head,
			baseRef:          base,
			prTitle:          current.Title,
			prBody:           current.Body,
			stackPlanJSON:    stackPlanJSON,
			reason:           "pull_request.queued",
			triggeredBy:      "BoopPr (queued)",
			installationID:   p.InstallationID,
			verifiedTenantID: p.TenantID,
		})
		if err != nil {
			h.logger.Warn("queue: dispatch failed", "owner", owner, "repo", repo, "pr", p.PRNumber, "err", err)
			return
		}
		switch res.Outcome {
		case outcomeAccepted, outcomeDuplicate:
			// Head-guarded: a push that replaced this row during the
			// submit survives for the next drain.
			if err := h.store.DeletePendingReview(ctx, owner, repo, p.PRNumber, p.HeadSHA); err != nil {
				h.logger.Warn("queue: clear dispatched head", "owner", owner, "repo", repo, "pr", p.PRNumber, "err", err)
			}
			// The parked submission already had a run row: it was
			// written when the delivery was acknowledged, before the
			// Lease was found busy. When the PR's head moved in the
			// meantime, that row belongs to a SHA nothing will ever
			// review, so it would sit pending forever. Close it and
			// point it at the run that replaces it.
			if head != p.HeadSHA {
				h.closeSupersededParkedRun(ctx, p.TenantID, owner, repo, p.PRNumber, p.HeadSHA, res.JobName)
			}
			h.logger.Info("dispatched queued review",
				"owner", owner, "repo", repo, "pr", p.PRNumber,
				"job", res.JobName, "queued_sha", p.HeadSHA, "sha", head)
			return
		case outcomeQueued:
			// Another review took the Lease inside the submit.
			// submitJobCore re-parked the head; keep it.
			h.logger.Info("queued review re-parked on lease contention", "owner", owner, "repo", repo, "pr", p.PRNumber)
			return
		case outcomeRateLimited:
			h.logger.Info("queued review rate-limited; keeping head", "owner", owner, "repo", repo, "pr", p.PRNumber, "reason", res.ResetReason)
			return
		case outcomeRefused:
			// A policy refusal cannot succeed on retry.
			h.logger.Warn("queued review refused; dropping head", "owner", owner, "repo", repo, "pr", p.PRNumber, "reason", res.ResetReason)
			if err := h.store.DeletePendingReview(ctx, owner, repo, p.PRNumber, p.HeadSHA); err != nil {
				h.logger.Warn("queue: clear refused head", "owner", owner, "repo", repo, "pr", p.PRNumber, "err", err)
			}
			return
		}
	}
}
