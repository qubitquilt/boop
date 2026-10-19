package webhook

// BOOP-303: coalesce commits that arrive mid-run.
//
// A plain `synchronize` used to be acked-ignored: only the auto-fix
// trailer re-triggered a review. A human push that landed while a
// review Job was running was therefore never reviewed — the in-flight
// run had already checked out the older head, and no later delivery
// existed to pick the new one up.
//
// Two signals close the gap:
//
//  1. The webhook path. A plain synchronize checks whether a review
//     Job for this PR is still active. If it is, the newest head SHA
//     is recorded in pr_pending_reviews and the delivery is acked
//     `accepted` (coalesced) instead of starting a second Job. If no
//     Job is active, the push is a normal review.
//  2. The runner's terminal status POST. The runner reads the PR's
//     current head before reporting done/failed and includes
//     `latest_head_sha` when it moved after checkout. The receiver
//     records that as the same pending row, so a missed delivery or a
//     push that arrived after the webhook's active check is still
//     covered.
//
// The terminal path (RecordStatus and the K8s reconciler) dispatches
// exactly one follow-up for the pending SHA after the run exits. The
// head-guarded delete means a push that supersedes the pending SHA
// between the read and the delete survives. The per-SHA Job-name check
// means an @BoopPr-triggered run for the same SHA is not duplicated.
//
// Delivery-id dedup is untouched: it keys on X-GitHub-Delivery, and the
// follow-up is a new Job, not a replay of the same delivery.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// hasActiveReviewForPR reports whether any non-terminal review Job for
// this PR is in the namespace. The Job name carries
// (owner, repo, number, sha), so the label selector narrows to the PR
// and the name prefix narrows to the repo. PR numbers repeat across
// repos, which is why the prefix check is not optional.
func (h *Handler) hasActiveReviewForPR(ctx context.Context, owner, repo string, number int) (bool, error) {
	if h.kube == nil {
		return false, nil
	}
	jobs, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).List(ctx, metav1.ListOptions{
		LabelSelector: fmt.Sprintf("app=boop,pr-number=%d", number),
	})
	if err != nil {
		return false, err
	}
	prefix := store.BuildJobName(owner, repo, number, "")
	for i := range jobs.Items {
		job := &jobs.Items[i]
		if !strings.HasPrefix(job.Name, prefix) {
			continue
		}
		if jobIsTerminal(job) {
			continue
		}
		return true, nil
	}
	return false, nil
}

// handleSynchronize is the plain-push path. It either starts a review
// (no run in flight) or records the coalesced head (a run is in
// flight). The caller has already applied the skip-label, pause, and
// tenant gates.
func (h *Handler) handleSynchronize(
	ctx context.Context,
	w http.ResponseWriter,
	delivery string,
	installationID int64,
	tenantID string,
	pr prMeta,
) {
	// Resolve the PR's current head before recording anything. A
	// delivery can arrive late (GitHub retries, or two pushes race),
	// and its payload's SHA may already be superseded. Writing the
	// fresh head is what keeps pr_pending_reviews monotonic: the
	// upsert is newest-write-wins, so the contract depends on the
	// caller passing the newest head. A failed read falls back to the
	// event SHA only when there is no newer pending head to preserve.
	var client *boopgithub.Client
	headResolved := false
	if h.ghClient != nil {
		client = h.ghClient.ClientFor(installationID)
		if current, err := client.FetchPullRequest(ctx, pr.Owner, pr.Repo, pr.Number); err == nil && current != nil && current.HeadSHA != "" {
			headResolved = true
			if current.BaseRef != "" {
				// The base ref can move even when the head did not.
				pr.BaseRef = current.BaseRef
			}
			if current.HeadSHA != pr.HeadSHA {
				h.logger.Info("coalesce: delivery head superseded; using current PR head",
					"delivery", delivery, "event_sha", pr.HeadSHA, "current_sha", current.HeadSHA)
				pr.HeadSHA = current.HeadSHA
			}
		} else if err != nil {
			h.logger.Warn("coalesce: current-head read failed; using event head",
				"delivery", delivery, "err", err)
		}
	}
	active, err := h.hasActiveReviewForPR(ctx, pr.Owner, pr.Repo, pr.Number)
	if err != nil {
		// Fail closed: without the active check a second Job could race
		// the in-flight one. A 5xx makes GitHub redeliver.
		h.logger.Warn("coalesce: active-job check failed", "delivery", delivery, "err", err)
		http.Error(w, "kube error", http.StatusInternalServerError)
		return
	}
	if active {
		if h.store == nil {
			// The data layer is how the pending head survives the run.
			// Without it, retrying the delivery is the only safe answer.
			http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
			return
		}
		if !headResolved {
			// The head is unresolved and the event SHA may be stale. If a
			// pending row already exists, keep it: writing the event SHA
			// here is exactly how an older redelivery moves the row
			// backwards. A failed presence read is not "no row" — it is
			// unknown, and writing through it re-arms the same overwrite.
			existing, err := h.store.GetPendingReview(ctx, pr.Owner, pr.Repo, pr.Number)
			if err == nil && existing.HeadSHA != "" {
				h.logger.Warn("coalesce: head unresolved; keeping the existing pending head",
					"delivery", delivery, "pending_sha", existing.HeadSHA, "event_sha", pr.HeadSHA)
				writeAck(w, "accepted", "coalesced; keeping the newer pending head", delivery)
				return
			}
			if err != nil && !errors.Is(err, store.ErrUnknownPendingReview) {
				// Fail closed: a retry is safer than a backwards write.
				h.logger.Warn("coalesce: pending-head read failed", "delivery", delivery, "err", err)
				http.Error(w, "store error", http.StatusInternalServerError)
				return
			}
		}
		if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
			TenantID:       tenantID,
			Owner:          pr.Owner,
			Repo:           pr.Repo,
			PRNumber:       pr.Number,
			HeadSHA:        pr.HeadSHA,
			BaseRef:        pr.BaseRef,
			InstallationID: installationID,
		}); err != nil {
			h.logger.Warn("coalesce: record pending head", "delivery", delivery, "err", err)
			http.Error(w, "store error", http.StatusInternalServerError)
			return
		}
		h.logger.Info("coalesced mid-run push",
			"delivery", delivery,
			"pr", fmt.Sprintf("%s/%s#%d", pr.Owner, pr.Repo, pr.Number),
			"sha", pr.HeadSHA)
		writeAck(w, "accepted", "coalesced; the in-flight run will review the newest head next", delivery)
		return
	}

	// No run in flight: this is an ordinary re-review of the new head.
	if claimed, _ := h.claimJobSlot(ctx, delivery, pr.Owner, pr.Repo, pr.Number, pr.HeadSHA, w); !claimed {
		return
	}
	reviewNumber := 1
	previousHeadSHA := ""
	if client != nil {
		var err error
		reviewNumber, previousHeadSHA, err = h.computeReviewNumber(ctx, client, pr.Owner, pr.Repo, pr.Number)
		if err != nil {
			h.logger.Warn("count prior reviews", "delivery", delivery, "err", err)
			reviewNumber = 1
			previousHeadSHA = ""
		}
	}
	accepted, _ := h.submitJob(ctx, w, submitJobArgs{
		delivery:          delivery,
		owner:             pr.Owner,
		repo:              pr.Repo,
		number:            pr.Number,
		headSHA:           pr.HeadSHA,
		baseRef:           pr.BaseRef,
		previousHeadSHA:   previousHeadSHA,
		reason:            "pull_request.synchronize",
		triggeredBy:       pr.SenderLogin,
		triggeredByUserID: pr.AuthorUserID,
		installationID:    installationID,
		reviewNumber:      reviewNumber,
		labels:            pr.Labels,
		verifiedTenantID:  tenantID,
	})
	if accepted && h.store != nil {
		// The head we just submitted is the PR's current head when the
		// fresh read succeeded, so ANY pending row is older or equal and
		// would otherwise dispatch a superseded review. When the read
		// did not resolve, only the exact SHA is safe to clear.
		var err error
		if headResolved {
			err = h.store.DeletePendingReviewByPR(ctx, pr.Owner, pr.Repo, pr.Number)
		} else {
			err = h.store.DeletePendingReview(ctx, pr.Owner, pr.Repo, pr.Number, pr.HeadSHA)
		}
		if err != nil {
			h.logger.Warn("coalesce: clear pending head", "delivery", delivery, "err", err)
		}
	}
}

// recordPendingHead folds the runner's terminal `latest_head_sha`
// signal into the same pending row the webhook path writes. It is a
// no-op when the head is unchanged or the signal is absent.
func (h *Handler) recordPendingHead(ctx context.Context, runID, latestHead string) {
	if h.store == nil || latestHead == "" {
		return
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		// A lost signal means a mid-run push may go unreviewed unless a
		// synchronize delivery also recorded it. Warn so it is visible.
		h.logger.Warn("coalesce: latest-head signal for unknown run", "run", runID, "err", err)
		return
	}
	if latestHead == run.CommitSHA {
		return
	}
	if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
		TenantID:       run.TenantID,
		Owner:          run.Owner,
		Repo:           run.Repo,
		PRNumber:       run.PRNumber,
		HeadSHA:        latestHead,
		BaseRef:        run.BaseRef,
		InstallationID: run.InstallationID,
	}); err != nil {
		h.logger.Warn("coalesce: record runner latest-head signal", "run", runID, "err", err)
	}
}

// dispatchPendingReview starts the one follow-up for the PR's pending
// head. It is safe to call from both the terminal status handler and
// every reconciler tick: the job-slot check and the head-guarded delete
// make it idempotent.
func (h *Handler) dispatchPendingReview(ctx context.Context, runID string) {
	if h.store == nil || h.kube == nil {
		return
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		return
	}
	pending, err := h.store.GetPendingReview(ctx, run.Owner, run.Repo, run.PRNumber)
	if errors.Is(err, store.ErrUnknownPendingReview) {
		return
	}
	if err != nil {
		h.logger.Warn("coalesce: read pending head", "run", runID, "err", err)
		return
	}
	if pending.HeadSHA == run.CommitSHA {
		// The run already covered this head (the signal arrived after
		// checkout, but the Job was started for the same SHA).
		if err := h.store.DeletePendingReview(ctx, run.Owner, run.Repo, run.PRNumber, pending.HeadSHA); err != nil {
			h.logger.Warn("coalesce: clear same-head pending", "run", runID, "err", err)
		}
		return
	}
	jobName := store.BuildJobName(run.Owner, run.Repo, run.PRNumber, pending.HeadSHA)
	switch h.checkJobSlot(ctx, jobName) {
	case jobSlotActive, jobSlotSucceeded:
		// A newer delivery or an @BoopPr request already scheduled (or
		// finished) this SHA. The push is covered; drop the pending row.
		if err := h.store.DeletePendingReview(ctx, run.Owner, run.Repo, run.PRNumber, pending.HeadSHA); err != nil {
			h.logger.Warn("coalesce: clear covered pending", "run", runID, "err", err)
		}
		return
	case jobSlotError:
		// Keep the row; the next reconciler tick retries.
		h.logger.Warn("coalesce: job-slot check failed", "run", runID, "job", jobName)
		return
	}
	res, err := h.submitJobCore(ctx, submitJobArgs{
		delivery:          "coalesced-" + runID,
		owner:             run.Owner,
		repo:              run.Repo,
		number:            run.PRNumber,
		headSHA:           pending.HeadSHA,
		baseRef:           pending.BaseRef,
		previousHeadSHA:   run.CommitSHA,
		reason:            "pull_request.synchronize.coalesced",
		triggeredBy:       "BoopPr (coalesced push)",
		triggeredByUserID: 0,
		installationID:    pending.InstallationID,
		reviewNumber:      run.ReviewNumber + 1,
		verifiedTenantID:  pending.TenantID,
	})
	if err != nil {
		// Keep the row. A lease held by the still-exiting pod is the
		// common answer here; the reconciler retries after it releases.
		h.logger.Warn("coalesce: follow-up submit failed", "run", runID, "err", err)
		return
	}
	switch res.Outcome {
	case outcomeAccepted, outcomeDuplicate:
		if err := h.store.DeletePendingReview(ctx, run.Owner, run.Repo, run.PRNumber, pending.HeadSHA); err != nil {
			h.logger.Warn("coalesce: clear dispatched pending", "run", runID, "err", err)
		}
		h.logger.Info("dispatched coalesced review",
			"run", runID, "job", res.JobName, "sha", pending.HeadSHA,
			"previous", run.CommitSHA, "review_number", run.ReviewNumber+1)
	case outcomeRateLimited:
		// The cap resets; keep the row so a later tick can dispatch.
		h.logger.Info("coalesced review rate-limited; keeping pending head",
			"run", runID, "reason", res.ResetReason)
	case outcomeRefused:
		// A policy refusal (allowlist, tenant mismatch) is deliberate.
		// Drop the row but say so loudly; retrying cannot succeed.
		h.logger.Warn("coalesced review refused; dropping pending head",
			"run", runID, "reason", res.ResetReason, "detail", res.Detail)
		if err := h.store.DeletePendingReview(ctx, run.Owner, run.Repo, run.PRNumber, pending.HeadSHA); err != nil {
			h.logger.Warn("coalesce: clear refused pending", "run", runID, "err", err)
		}
	}
}
