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
// The reconciler defers while a newer review for the PR is in flight;
// that run's own terminal transition owns the dispatch.
//
// Delivery-id dedup is untouched: it keys on X-GitHub-Delivery, and the
// follow-up is a new Job, not a replay of the same delivery.

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// pendingReviewRead resolves the read seam: the injected reader when
// one is wired, otherwise the concrete store. The bool reports
// whether a reader is WIRED, not whether a read succeeded — the
// caller's error handling answers that. false means neither is
// wired, the returned reader is nil, and it must not be called. Call
// sites that also write pending rows keep their h.store guard for
// the write half.
func (h *Handler) pendingReviewRead() (pendingReviewReader, bool) {
	if h.pendingReads != nil {
		return h.pendingReads, true
	}
	if h.store == nil {
		return nil, false
	}
	return h.store, true
}

// hasActiveReviewForPR reports whether any non-terminal review Job for
// this PR is in the namespace.
//
// The Job carries its coordinates in annotations and its pull request
// in a label, so the label selector narrows to the pull request and
// the annotations narrow to the repository. PR numbers repeat across
// repos, which is why the annotation check is not optional. The name
// is not read: BOOP-522 made the run id a digest, so a name cannot
// be matched against a coordinate any more.
//
// The facet decides whose review this is. A Job of another runner type
// — a coding run, an auto-fix — is not an active review of this pull
// request, and reading it as one would hold back a review that has
// nothing to do with it. A Job with no facet label predates the facet
// and is a review.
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
	for i := range jobs.Items {
		job := &jobs.Items[i]
		if job.Annotations["boop/owner"] != owner || job.Annotations["boop/repo"] != repo {
			continue
		}
		if facet := job.Labels["boop/facet"]; facet != "" && facet != reviewFacet {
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
	// Snapshot the pending row BEFORE the fresh head read below. A row
	// that exists at this moment was written from an observation older
	// than the read, so the head this delivery submits covers it and it
	// is safe to clear after the submit. A row written after this point
	// (a concurrent delivery inside the submit window) may hold a newer
	// head; only the SHAs observed here and the submitted SHA get
	// deleted, so such a row survives to be dispatched once this run
	// exits. A failed snapshot read is unknown, not empty: no snapshot
	// SHA joins the delete set, and the submitted SHA alone is cleared.
	var pendingBefore store.PendingReview
	pendingKnown := false
	if h.ghClient != nil {
		if read, available := h.pendingReviewRead(); available {
			p, err := read.GetPendingReview(ctx, pr.Owner, pr.Repo, pr.Number)
			switch {
			case err == nil && p.HeadSHA != "":
				pendingBefore, pendingKnown = p, true
			case err != nil && !errors.Is(err, store.ErrUnknownPendingReview):
				h.logger.Warn("coalesce: pending-head snapshot read failed", "delivery", delivery, "err", err)
			}
		}
	}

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
			read, _ := h.pendingReviewRead()
			existing, err := read.GetPendingReview(ctx, pr.Owner, pr.Repo, pr.Number)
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
	if claimed, _ := h.claimJobSlot(ctx, delivery, tenantID, pr.Owner, pr.Repo, pr.Number, pr.HeadSHA, w); !claimed {
		return
	}
	// BOOP-524: the review number is resolved once, from the pull
	// request's runs. The GitHub call stays for the previous head
	// SHA (the runner's prior-review context).
	previousHeadSHA := ""
	if client != nil {
		_, lastSHA, err := h.computeReviewNumber(ctx, client, pr.Owner, pr.Repo, pr.Number)
		if err != nil {
			h.logger.Warn("count prior reviews", "delivery", delivery, "err", err)
			previousHeadSHA = ""
		} else {
			previousHeadSHA = lastSHA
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
		labels:            pr.Labels,
		verifiedTenantID:  tenantID,
	})
	if accepted && h.store != nil {
		h.clearPendingHeadsAfterSubmit(ctx, delivery, pr, pendingBefore, pendingKnown, headResolved)
	}
}

// clearPendingHeadsAfterSubmit deletes the pending rows this delivery
// knows are covered, never by PR. The submitted head was the PR's
// current head when the fresh read succeeded, so the pre-read snapshot
// row is older or equal and must not survive to dispatch a superseded
// review — but a row a concurrent delivery wrote inside the submit
// window may hold a newer head, and erasing it would lose that push
// (if this run died before a status POST, nothing else would re-record
// it). That is the ordering contract handleSynchronize's snapshot
// comment carries: the snapshot must be taken before the fresh head
// read, because only SHAs observed before it can be proven covered. A
// failed snapshot read is unknown, not empty, so no snapshot SHA joins
// the delete set. When the head did not resolve, only the exact event
// SHA is safe to clear.
func (h *Handler) clearPendingHeadsAfterSubmit(ctx context.Context, delivery string, pr prMeta, pendingBefore store.PendingReview, pendingKnown, headResolved bool) {
	shas := []string{pr.HeadSHA}
	if headResolved && pendingKnown && pendingBefore.HeadSHA != pr.HeadSHA {
		shas = append(shas, pendingBefore.HeadSHA)
	}
	for _, sha := range shas {
		if err := h.store.DeletePendingReview(ctx, pr.Owner, pr.Repo, pr.Number, sha); err != nil {
			h.logger.Warn("coalesce: clear pending head", "delivery", delivery, "sha", sha, "err", err)
		}
	}
}

// recordPendingHead folds the runner's terminal `latest_head_sha`
// signal into the same pending row the webhook path writes. It is a
// no-op when the head is unchanged or the signal is absent.
//
// The runner reads the PR's head BEFORE posting the terminal status,
// so a push whose delivery lands inside that window writes a row with
// a newer observation. This is the third producer UpsertPendingReview
// warns about, and it has no fresh read of its own — so it writes only
// when no row exists or the row still holds this run's own checkout
// SHA. Overwriting any other head can move the row backwards, and the
// head-guarded delete would then drop that push before it is reviewed.
// Skipping a row written before the runner's read costs little: that
// row's SHA is older, and the run dispatched for it records its own
// latest_head_sha at ITS terminal transition.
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
	read, _ := h.pendingReviewRead()
	existing, err := read.GetPendingReview(ctx, run.Owner, run.Repo, run.PRNumber)
	switch {
	case errors.Is(err, store.ErrUnknownPendingReview):
		// No row yet: the runner's end-of-run observation is the
		// freshest signal anyone holds. Record it.
	case err != nil:
		// Unknown, not empty — the same rule handleSynchronize
		// follows: never write through a failed presence read. A
		// redelivered status POST or the next push re-arms the signal.
		h.logger.Warn("coalesce: pending-head read failed", "run", runID, "err", err)
		return
	case existing.HeadSHA == latestHead:
		return
	case existing.HeadSHA != run.CommitSHA:
		// A push delivery wrote this row, and it may hold a head newer
		// than what the runner observed. Keep it.
		h.logger.Info("coalesce: keeping a newer pending head over the runner signal",
			"run", runID, "pending_sha", existing.HeadSHA, "signal_sha", latestHead)
		return
	}
	// Reaching here means no row existed, or the row still held this
	// run's checkout SHA; the runner's observation is newer than both.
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
// make it idempotent. The bool reports whether a Job now exists for
// this head; the reconciler uses it to avoid queueing another PR on a
// Lease this very tick just claimed.
func (h *Handler) dispatchPendingReview(ctx context.Context, runID string) bool {
	if h.store == nil || h.kube == nil {
		return false
	}
	run, err := h.store.GetRun(ctx, runID)
	if err != nil {
		return false
	}
	read, _ := h.pendingReviewRead()
	pending, err := read.GetPendingReview(ctx, run.Owner, run.Repo, run.PRNumber)
	if errors.Is(err, store.ErrUnknownPendingReview) {
		return false
	}
	if err != nil {
		h.logger.Warn("coalesce: read pending head", "run", runID, "err", err)
		return false
	}
	if pending.HeadSHA == run.CommitSHA {
		// The run already covered this head (the signal arrived after
		// checkout, but the Job was started for the same SHA).
		if err := h.store.DeletePendingReview(ctx, run.Owner, run.Repo, run.PRNumber, pending.HeadSHA); err != nil {
			h.logger.Warn("coalesce: clear same-head pending", "run", runID, "err", err)
		}
		return false
	}
	// BOOP-522: the follow-up run's identity. The tenant, the facet
	// and the anchor come from the run it follows, so the follow-up
	// is the same kind of run about the same subject.
	anchorType, anchorRef := run.Anchor()
	jobName := store.BuildJobName(store.JobIdentity{
		TenantID:   run.TenantID,
		Facet:      store.FacetOrDefault(run.Facet),
		Owner:      run.Owner,
		Repo:       run.Repo,
		AnchorType: anchorType,
		AnchorRef:  anchorRef,
		SHA:        pending.HeadSHA,
	})
	switch h.checkJobSlot(ctx, jobName) {
	case jobSlotActive, jobSlotSucceeded:
		// A newer delivery or an @BoopPr request already scheduled (or
		// finished) this SHA. The push is covered; drop the pending row.
		if err := h.store.DeletePendingReview(ctx, run.Owner, run.Repo, run.PRNumber, pending.HeadSHA); err != nil {
			h.logger.Warn("coalesce: clear covered pending", "run", runID, "err", err)
		}
		return true
	case jobSlotError:
		// Keep the row; the next reconciler tick retries.
		h.logger.Warn("coalesce: job-slot check failed", "run", runID, "job", jobName)
		return false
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
		verifiedTenantID:  pending.TenantID,
	})
	if err != nil {
		// Keep the row. A lease held by the still-exiting pod is the
		// common answer here; the reconciler retries after it releases.
		h.logger.Warn("coalesce: follow-up submit failed", "run", runID, "err", err)
		return false
	}
	switch res.Outcome {
	case outcomeAccepted, outcomeDuplicate:
		if err := h.store.DeletePendingReview(ctx, run.Owner, run.Repo, run.PRNumber, pending.HeadSHA); err != nil {
			h.logger.Warn("coalesce: clear dispatched pending", "run", runID, "err", err)
		}
		h.logger.Info("dispatched coalesced review",
			"run", runID, "job", res.JobName, "sha", pending.HeadSHA,
			"previous", run.CommitSHA, "review_number", run.ReviewNumber+1)
		return true
	case outcomeQueued:
		// The repo Lease was taken by another review. submitJobCore
		// already re-recorded this head; keep the row for the drain.
		h.logger.Info("coalesced review queued on lease contention; keeping pending head", "run", runID)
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
	return false
}
