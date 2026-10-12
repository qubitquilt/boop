package webhook

// BOOP-394: cancel a running review. Product decisions
// recorded with the maintainer before this code:
//
//   1. `canceled` is a fifth run status (not `failed` + a
//      failure class) and does NOT count against the tenant's
//      daily cap — a tenant who cancels a runaway should not
//      pay for it twice.
//   2. Recorded spend stays recorded; refunds ride the
//      existing manual flow.
//   3. Platform admin only; tenant-facing cancel would be a
//      separate decision.
//
// Mechanics: the handler deletes the K8s Job (the run id IS
// the Job name) and records the cancel request on the run row
// — it deliberately does NOT write status. The reconciler owns
// terminal classification; MarkCanceledRuns transitions the
// row on its next tick (≤30s), releases the tracked-PR anchor,
// and the orphan pass skips cancel-requested rows so a deleted
// Job's run is never labeled a failure.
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
// the same confirm + reason discipline as rerun (BOOP-393).
// The reason is load-bearing: the audit row records it.
type cancelRequest struct {
	Confirm bool   `json:"confirm"`
	Reason  string `json:"reason"`
}

// AdminCancelRun handles POST /api/admin/runs/{id}/cancel
// (BOOP-394).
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
	h.logger.Info("run cancel requested", "run", id, "actor", actor, "reason", body.Reason)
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
