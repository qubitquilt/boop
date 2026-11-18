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
func (h *Handler) queueContendedSubmission(ctx context.Context, args submitJobArgs, tenantID, leaseName string) (bool, error) {
	if h.store == nil || args.explicitRerun || args.jobName != "" || args.parentRunID != "" {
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
		existing, err := read.GetPendingReview(parkCtx, args.owner, args.repo, args.number)
		switch {
		case err == nil && existing.HeadSHA != "":
			// Same head already parked: keep its original place in
			// the queue. A different head is a newer observation
			// than this submission (the webhook path resolves the
			// current head before submitting), so never overwrite
			// it with an older redelivery.
			h.logger.Info("submission already queued on lease contention",
				"delivery", args.delivery, "pr", fmt.Sprintf("%s/%s#%d", args.owner, args.repo, args.number),
				"pending_sha", existing.HeadSHA, "event_sha", args.headSHA)
			return true, nil
		case err != nil && !errors.Is(err, store.ErrUnknownPendingReview):
			h.logger.Warn("queue: pending-head read failed", "delivery", args.delivery, "err", err)
			return false, err
		}
	}
	if err := h.store.UpsertPendingReview(parkCtx, store.PendingReview{
		TenantID:       tenantID,
		Owner:          args.owner,
		Repo:           args.repo,
		PRNumber:       args.number,
		HeadSHA:        args.headSHA,
		BaseRef:        args.baseRef,
		InstallationID: args.installationID,
	}); err != nil {
		h.logger.Warn("queue: record pending head", "delivery", args.delivery, "err", err)
		return false, err
	}
	h.logger.Info("queued review on lease contention",
		"delivery", args.delivery, "lease", leaseName, "job", store.BuildJobName(store.JobIdentity{
			TenantID: tenantID,
			Owner:    args.owner,
			Repo:     args.repo,
			Anchor:   strconv.Itoa(args.number),
			SHA:      args.headSHA,
		}),
		"pr", fmt.Sprintf("%s/%s#%d", args.owner, args.repo, args.number), "sha", args.headSHA)
	return true, nil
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
		reviewNumber := 1
		if computed, _, cerr := h.computeReviewNumber(ctx, client, owner, repo, p.PRNumber); cerr == nil {
			reviewNumber = computed
		} else {
			h.logger.Warn("queue: count prior reviews", "owner", owner, "repo", repo, "pr", p.PRNumber, "err", cerr)
		}
		res, err := h.submitJobCore(ctx, submitJobArgs{
			delivery:         fmt.Sprintf("queued-%s-%d", p.HeadSHA, p.PRNumber),
			owner:            owner,
			repo:             repo,
			number:           p.PRNumber,
			headSHA:          head,
			baseRef:          base,
			reason:           "pull_request.queued",
			triggeredBy:      "BoopPr (queued)",
			installationID:   p.InstallationID,
			reviewNumber:     reviewNumber,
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
