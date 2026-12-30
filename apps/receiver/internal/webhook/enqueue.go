package webhook

// Durable workflow enqueue edge (BOOP-526).
//
// When BOOP_ORCHESTRATOR_DBOS=1, every review Job-creation path resolves
// a ReviewIntent, evaluates the synchronous predicate gates, records the
// initial runs row (status=queued, workflow_id, enqueued_at), and
// enqueues the durable review workflow instead of submitting a K8s Job
// inside the HTTP request budget.
//
// If workflow enqueue fails after a fresh runs row was inserted, the
// freshly inserted queued row is rolled back cleanly so a delivery is
// never half-accepted.

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// ErrReviewWorkflowNotFound reports that CancelReview named a workflow
// id with no workflow behind it: it already completed, or the run never
// had one (the legacy direct-Job path). It is routine, not a failure to
// reach DBOS, so callers log it at debug while any other error is a
// warning.
var ErrReviewWorkflowNotFound = errors.New("review workflow not found")

// ReviewEnqueuer enqueues a resolved ReviewIntent on the durable
// orchestrator's review queue (BOOP-526) and cancels a run's workflow
// when the run is canceled (#1602).
//
// *workflow.Orchestrator satisfies it; unit tests inject a recording
// fake. It is nil when BOOP_ORCHESTRATOR_DBOS is off.
type ReviewEnqueuer interface {
	EnqueueReview(ctx context.Context, workflowID string, intent ReviewIntent) (string, error)
	// CancelReview stops a run's durable review workflow. It is what
	// frees the review queue's partition slot: the queue runs up to
	// the mode's partition concurrency (1 in shared mode,
	// ReviewPartitionConcurrency in isolated mode) per tenant/repo
	// partition, and a workflow parked on its terminal receive holds
	// one of those slots until it is canceled or times out.
	//
	// It returns ErrReviewWorkflowNotFound when the id names no
	// workflow, and another error when DBOS could not be reached or
	// the cancel failed. The DBOS cancel takes no caller context
	// today, so ctx does not bound the call; pass one detached from
	// the request so a future context-aware cancel is not tied to the
	// client connection.
	CancelReview(ctx context.Context, workflowID string) error
}

// SetReviewEnqueuer attaches the durable orchestrator's enqueue edge to
// the handler (BOOP-526). Called once at boot from cmd/receiver/main.go
// after attachOrchestrator succeeds, before the HTTP server starts.
func (h *Handler) SetReviewEnqueuer(e ReviewEnqueuer) {
	h.reviewEnqueuer = e
}

// validateIntentForEnqueue runs the shared buildJob coordinate checks
// so malformed webhooks (bad base ref, bad head SHA, invalid
// installation id or PR number) fail fast with 400 in the HTTP handler
// instead of enqueueing a workflow that can never build a Job.
func validateIntentForEnqueue(intent ReviewIntent) error {
	if _, err := validateReviewJobInputs(
		intent.BaseRef,
		strconv.FormatInt(intent.InstallationID, 10),
		intent.PreviousHeadSHA,
		intent.HeadSHA,
		strconv.Itoa(intent.PRNumber),
	); err != nil {
		return fmt.Errorf("%w: %v", errBuildJobSpec, err)
	}
	return nil
}

// enqueueIntent persists the initial queued runs row (with workflow_id
// and enqueued_at) and enqueues the durable review workflow on
// workflow.ReviewQueue (BOOP-526).
//
// When a fresh row is inserted and the workflow enqueue subsequently
// fails, the row is rolled back cleanly (including clearing
// superseded_by_id on a lineage rerun's parent) so a delivery is never
// half-accepted. When a row already exists for the deterministic run id,
// it is never overwritten back to queued: non-queued rows return
// outcomeDuplicate immediately, and an existing queued row ensures the
// workflow is enqueued idempotently before returning outcomeDuplicate.
func (h *Handler) enqueueIntent(ctx context.Context, resolved resolvedIntent) (submitJobResult, error) {
	intent := resolved.Intent
	runID := intent.JobName()
	workflowID := intent.WorkflowID()
	res := submitJobResult{
		JobName:     runID,
		ParentRunID: intent.ParentRunID,
		WorkflowID:  workflowID,
	}

	if h.reviewEnqueuer == nil {
		h.recordSubmissionFailure(submissionFailWorkflowEnqueue)
		return res, errors.New("durable orchestrator enqueuer is not configured")
	}
	if err := validateIntentForEnqueue(intent); err != nil {
		h.recordSubmissionFailure(submissionFailBuildSpec)
		return res, err
	}

	now := time.Now().UTC()
	anchorType, anchorRef := intent.anchor()
	run := store.Run{
		ID:             runID,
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
		Status:         store.StatusQueued,
		EnqueuedAt:     &now,
		ParentRunID:    intent.ParentRunID,
		WorkflowID:     workflowID,
		Facet:          store.FacetOrDefault(intent.Profile),
		Attempt:        intent.Attempt,
		StackVector:    intent.StackVectorJSON,
		StackRootKey:   store.StackRootKeyFromJSON(intent.StackVectorJSON, intent.Owner, intent.Repo),
	}

	inserted := false
	if h.store != nil {
		if intent.LineageRerun {
			if _, err := h.store.CreateRerun(ctx, run, intent.ParentRunID); err != nil {
				h.recordSubmissionFailure(submissionFailStore)
				return res, fmt.Errorf("create queued rerun: %w", err)
			}
			inserted = true
		} else {
			existing, didInsert, err := h.store.InsertQueuedRun(ctx, run)
			if err != nil {
				h.logger.Error("insert queued run", "delivery", intent.DeliveryID, "job", runID, "err", err)
				h.recordSubmissionFailure(submissionFailStore)
				return res, fmt.Errorf("insert queued run: %w", err)
			}
			inserted = didInsert
			if !inserted {
				if existing.WorkflowID != "" {
					workflowID = existing.WorkflowID
					res.WorkflowID = workflowID
				}
				if existing.Status == store.StatusQueued {
					// Idempotent enqueue in case an earlier process crashed
					// between committing the queued row and calling DBOS.
					if _, err := h.reviewEnqueuer.EnqueueReview(ctx, workflowID, intent); err != nil {
						h.recordSubmissionFailure(submissionFailWorkflowEnqueue)
						return res, fmt.Errorf("enqueue review workflow: %w", err)
					}
				}
				h.logger.Info("duplicate enqueue, run already exists",
					"delivery", intent.DeliveryID, "job", runID, "status", existing.Status, "workflow_id", workflowID)
				res.Outcome = outcomeDuplicate
				res.Detail = runID
				return res, nil
			}
		}
	}

	enqueuedID, err := h.reviewEnqueuer.EnqueueReview(ctx, workflowID, intent)
	if err != nil {
		if inserted && h.store != nil {
			rbCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			priorID := ""
			if intent.LineageRerun {
				priorID = intent.ParentRunID
			}
			if rbErr := h.store.RollbackQueuedRun(rbCtx, runID, workflowID, priorID); rbErr != nil {
				h.logger.Error("rollback queued run after enqueue failure",
					"delivery", intent.DeliveryID, "job", runID, "workflow_id", workflowID, "err", rbErr)
			}
			cancel()
		}
		h.recordSubmissionFailure(submissionFailWorkflowEnqueue)
		return res, fmt.Errorf("enqueue review workflow: %w", err)
	}
	if enqueuedID != "" {
		res.WorkflowID = enqueuedID
	}

	if intent.TenantID != "" && h.store != nil && intent.CohortUserID != 0 {
		if err := h.store.MarkPRTriggeredBy(ctx, intent.TenantID, intent.Owner, intent.Repo, intent.PRNumber, intent.CohortUserID, intent.TriggeredBy); err != nil {
			h.logger.Debug("mark pr triggered_by on enqueue", "delivery", intent.DeliveryID, "job", runID, "tenant", intent.TenantID, "user", intent.CohortUserID, "err", err)
		}
	}

	h.logger.Info("review workflow enqueued",
		"delivery", intent.DeliveryID,
		"job", runID,
		"workflow_id", res.WorkflowID,
		"pr", fmt.Sprintf("%s/%s#%d", intent.Owner, intent.Repo, intent.PRNumber),
		"sha", intent.HeadSHA,
		"previous_head_sha", intent.PreviousHeadSHA,
		"reason", intent.Reason,
		"installation_id", intent.InstallationID,
		"review_number", intent.ReviewNumber,
		"triggered_by", intent.TriggeredBy,
	)
	res.Outcome = outcomeAccepted
	return res, nil
}
