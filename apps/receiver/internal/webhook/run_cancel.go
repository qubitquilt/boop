package webhook

// BOOP-143: cancel a running review. Product decisions
// recorded with the maintainer before this code:
//
//   1. `canceled` is a fifth run status (not `failed` + a
//      failure class) and is excluded from the tenant's
//      reviews-today usage count.
//   2. Recorded spend stays recorded; refunds ride the
//      existing manual flow.
//   3. Platform admin only; tenant-facing cancel would be a
//      separate decision.
//
// Mechanics: the handler deletes the K8s Job (the run id IS
// the Job name), records the cancel request on the run row
// (deliberately NOT writing status), cancels the run's durable
// review workflow when the orchestrator is on, and releases the
// repository's per-repo Lease using CAS on holderIdentity == id
// so a deleted Job cannot leave the repo locked forever (#1447)
// — draining any queued review for that repo when the Lease is
// freed. A failed workflow cancel skips that release and drain
// so no queued review is enqueued behind a workflow that still
// holds its partition slot (#1660). The reconciler owns terminal
// classification; MarkCanceledRuns transitions the row on its
// next tick (≤30s), releases the tracked-PR anchor, and the
// orphan pass skips cancel-requested rows so a deleted Job's
// run is never labeled a failure.
//
// Race, written down per the discipline doc's "what remains
// valid after the first failure": if the Job COMPLETED between
// the status check and the delete, the delete is a K8s no-op
// (NotFound), the cancel request still lands on the now-terminal
// row as a no-op (RequestRunCancel matches 0 rows →
// ErrNotCancelable → 409 with the fresh status), and the
// reconciler's terminal pass classifies the run from the pod —
// the run ends terminal-correct either way, and the audit row
// records the attempt.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// cancelRequest is the body of POST /api/admin/runs/{id}/cancel —
// the same confirm + reason discipline as rerun (BOOP-142).
// The reason is load-bearing: the audit row records it.
type cancelRequest struct {
	Confirm bool   `json:"confirm"`
	Reason  string `json:"reason"`
}

// AdminCancelRun handles POST /api/admin/runs/{id}/cancel
// (BOOP-143).
func (h *Handler) AdminCancelRun(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		http.Error(w, "data layer disabled", http.StatusServiceUnavailable)
		return
	}
	if h.kube == nil {
		http.Error(w, "kube client not configured", http.StatusServiceUnavailable)
		return
	}
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing run id", http.StatusBadRequest)
		return
	}
	var body cancelRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if !body.Confirm {
		http.Error(w, "confirm: true required", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(body.Reason) == "" {
		http.Error(w, "reason is required", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), storeQueryTimeout)
	defer cancel()
	run, err := h.store.GetRun(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrUnknownRun) {
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin cancel get", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	// Only pending/running runs are cancelable — anything
	// terminal is a 409 with the current status (the caller
	// refreshes instead of erroring: the race resolved).
	if run.Status != store.StatusPending && run.Status != store.StatusRunning {
		writeJSON(w, http.StatusConflict, map[string]string{
			"reason": "run_already_terminal",
			"status": string(run.Status),
		})
		return
	}
	// The Job name IS the run id. Deleting a completed (or
	// never-created) Job is a K8s no-op (NotFound) — the
	// completed-between-check-and-delete race resolves
	// favorably and the audit row still records the attempt.
	propagation := metav1.DeletePropagationBackground
	err = h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).Delete(r.Context(), id, metav1.DeleteOptions{
		PropagationPolicy: &propagation,
	})
	if err != nil && !apierrors.IsNotFound(err) {
		h.logger.Warn("admin cancel job delete", "run", id, "err", err)
		http.Error(w, "job delete failed", http.StatusInternalServerError)
		return
	}
	actor := sessionActor(r)
	row, err := h.store.RequestRunCancel(ctx, id, actor)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNotCancelable):
			// The run went terminal between the check and
			// the delete — refresh, don't error.
			writeJSON(w, http.StatusConflict, map[string]string{
				"reason": "run_already_terminal",
				"status": string(row.Status),
			})
			return
		case errors.Is(err, store.ErrUnknownRun):
			// The row was pruned between the check and the
			// request — same 404-not-403 rule as the reads.
			http.Error(w, "run not found", http.StatusNotFound)
			return
		}
		h.logger.Warn("admin cancel request", "run", id, "err", err)
		http.Error(w, "store error", http.StatusInternalServerError)
		return
	}
	if _, err := h.store.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "run.cancel",
		Actor:    actor,
		TargetID: id,
		Details: store.MarshalDetails(map[string]any{
			"reason":       body.Reason,
			"prior_status": string(run.Status),
		}),
	}); err != nil {
		// Non-fatal, same trade as rerun's audit: the gap is
		// visible in the audit view, and the cancel itself
		// is done.
		h.logger.Warn("admin cancel audit", "run", id, "err", err)
	}
	// #1602: cancel the run's durable review workflow before the Lease
	// is released. The workflow is parked on its terminal receive, and
	// ReviewQueue registers partition concurrency 1 in shared mode and
	// ReviewPartitionConcurrency (10) in isolated mode (the deployed
	// mode) per tenant/repo partition, so a workflow left alive holds
	// one of those slots even after the Lease is free: the next queued
	// review would sit ENQUEUED with no Job until the receive times
	// out. Canceling first lets the drain below hand the slot straight
	// to the next review.
	//
	// Best-effort on the response: a DBOS error must not turn a
	// successful cancel into a 500. It is not best-effort on the drain
	// (#1660): a real cancel error means the workflow may still be
	// parked on its receive, so releasing the Lease and draining would
	// enqueue the next review behind the zombie receive. Skip the
	// release/drain and report the state in the logs instead; the
	// ErrReviewWorkflowNotFound case has no workflow holding a slot,
	// so the normal drain still applies. The context is detached from
	// the request so a client disconnect does not skip the call, but
	// it does not bound it: dbos.CancelWorkflow takes no caller
	// context, so the wait is bounded only by the DBOS client's own
	// retry policy. The stored workflow id is the one the completion
	// bridge addresses; the deterministic review:<runID> is the
	// fallback for a row enqueued before the column was written (or a
	// run that never had a workflow, where the cancel reports
	// ErrReviewWorkflowNotFound).
	workflowCancelFailed := false
	if h.reviewEnqueuer != nil {
		workflowID := run.WorkflowID
		if workflowID == "" {
			workflowID = ReviewWorkflowID(run.ID)
		}
		if err := h.reviewEnqueuer.CancelReview(context.WithoutCancel(r.Context()), workflowID); err != nil {
			if errors.Is(err, ErrReviewWorkflowNotFound) {
				h.logger.Debug("admin cancel workflow: no workflow to cancel", "run", id, "workflow_id", workflowID)
			} else {
				workflowCancelFailed = true
				h.logger.Warn("admin cancel workflow: skipped lease release and queue drain",
					"run", id, "workflow_id", workflowID, "err", err)
			}
		}
	}
	if !workflowCancelFailed {
		// #1447: the Job was just deleted, so the reconciler's
		// terminal-Job pass will never see it again. Release the
		// repo's Lease with CAS on holderIdentity == id (preserving
		// any other live holder) and drain queued work if we freed
		// it. Best-effort with a detached timeout so a client
		// disconnect after the cancel does not strand the Lease;
		// the reconciler's orphaned-Lease sweep is the backstop if
		// this call fails.
		releaseCtx, releaseCancel := context.WithTimeout(context.WithoutCancel(r.Context()), storeQueryTimeout)
		defer releaseCancel()
		h.releaseLeaseForCanceledRun(releaseCtx, run)
	}
	h.logger.Info("run cancel requested", "run", id, "actor", actor, "reason", body.Reason,
		"workflow_cancel_failed", workflowCancelFailed)
	// The 202 body carries only what the status code does not:
	// the run it landed on and the actor it recorded (also in
	// the audit row). The constant `note` field the first draft
	// added is gone — the boop review flagged it as a value
	// that never changes, the same shape rerun deleted from
	// its own wire format.
	writeJSON(w, http.StatusAccepted, map[string]string{
		"run_id":       id,
		"requested_by": actor,
	})
}

// releaseLeaseForCanceledRun frees the repository's Lease if the
// canceled run still holds it (CAS on holderIdentity == run.ID) and
// drains any queued review for that repository.
func (h *Handler) releaseLeaseForCanceledRun(ctx context.Context, run store.Run) {
	leaseName, err := h.resolveTenantRepoLeaseName(ctx, run.TenantID, run.InstallationID, run.Owner, run.Repo)
	if err != nil {
		h.logger.Warn("admin cancel release lease: resolve lease", "run", run.ID, "err", err)
		return
	}
	if leaseName == "" {
		return
	}
	released, err := ReleaseLease(ctx, h.kube, h.cfg.TargetNamespace, leaseName, run.ID)
	if err != nil {
		if errors.Is(err, errLeaseNotProvisioned) {
			h.logger.Debug("admin cancel release lease: lease not provisioned", "run", run.ID, "lease", leaseName)
			return
		}
		h.logger.Warn("admin cancel release lease", "run", run.ID, "lease", leaseName, "err", err)
		return
	}
	if !released {
		return
	}
	h.logger.Info("released lease on cancel", "run", run.ID, "lease", leaseName)
	drainCtx, drainCancel := context.WithTimeout(context.WithoutCancel(ctx), reconcileTickTimeout)
	defer drainCancel()
	h.drainQueuedReviewForRepoExcluding(drainCtx, run.Owner, run.Repo, 0, nil)
}
