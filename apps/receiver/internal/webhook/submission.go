package webhook

// The submit service's public edge (BOOP-525).
//
// submit.go owns the ordering (runs row, then Lease, then Job) and is the
// only code that builds a review Job. This file exposes that service to
// the durable workflow without widening it: the workflow hands over a
// ReviewIntent and gets a small, serializable Submission back. It does
// not build a Job or choose the ordering. On a duplicate it reads the
// existing Job's deadline directly, because that Job — not a rebuilt
// spec — is the one the workflow waits for.
//
// The workflow checkpoints the Submission as its first step's output. A
// re-run after a crash calls this edge again; an `AlreadyExists` from the
// Job create is reported as a duplicate, which the workflow treats as
// success — the Job it is waiting for is already there.

import (
	"context"
	"errors"
	"fmt"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// ErrSubmissionParked marks a submission admitted to the pending queue
// rather than rejected: a held per-repo Lease, the tenant's concurrency
// budget, or same-stack serialization parked the review in
// pr_pending_reviews and no Job was created. It is not a submit failure.
var ErrSubmissionParked = errors.New("review submission is parked")

// Submission is the serializable result of submitting a review.
//
// It is the first step's output, so every field is a value the workflow
// can checkpoint and read after a restart.
type Submission struct {
	// JobName is the run id the submit service named. It is also the
	// identity the terminal POST and the workflow's receive use.
	JobName string `json:"job_name"`
	// Outcome is "accepted" or "duplicate". A duplicate means the
	// Job already exists, which is a success for a re-run of the step.
	Outcome string `json:"outcome"`
	// ActiveDeadlineSeconds is the Job's effective deadline (first
	// review, re-review, tenant override, profile override, capped).
	// The workflow derives its receive timeout from it, so the wait
	// covers the Job and the runner's post-deadline grace.
	ActiveDeadlineSeconds int64 `json:"active_deadline_seconds"`
}

// SubmitIntent submits the Job for an intent through the shared submit
// service.
//
// The typical ingress resolver resolves the tenant inline configuration
// and the feature flags beside the intent. A workflow carries only the
// serializable intent, so this edge resolves those two inputs here and
// then delegates to the same submitIntent every other path uses. No Job
// is built here: the ordering and the duplicate guard stay in submit.go.
//
// A contended submit parks the review in pr_pending_reviews and reports
// outcomeQueued. It is not a failure of the submit service, but there is
// no Job the workflow can wait on, so it is surfaced as
// ErrSubmissionParked: the workflow ends cleanly without a receive and
// leaves the pending row intact for the queue drain.
func (h *Handler) SubmitIntent(ctx context.Context, intent ReviewIntent) (Submission, error) {
	resolved := resolvedIntent{
		Intent: intent,
		Inline: h.resolveTenantConfigInline(ctx, intent.TenantID),
		Flags:  h.resolveFeatureFlagSetForSubmit(ctx, intent.TenantID, intent.Owner, intent.Repo, intent.CohortUserID),
	}
	res, err := h.submitIntent(ctx, resolved)
	if err != nil {
		return Submission{}, err
	}
	sub := Submission{
		JobName:               res.JobName,
		ActiveDeadlineSeconds: res.ActiveDeadlineSeconds,
	}
	switch res.Outcome {
	case outcomeAccepted, outcomeDuplicate:
		// The Job exists either way. For a step that re-runs after a
		// crash, a duplicate is the success that proves idempotency.
		//
		// The submit service rebuilds the Job spec to discover the
		// duplicate. That spec can carry a different effective deadline
		// than the Job that is already running — a tenant override or
		// profile can change between a crash and this retry. The
		// workflow's receive timeout has to track the Job that exists,
		// so read the deadline off that Job, never off the rebuilt
		// spec (PR #1295 F1).
		if res.Outcome == outcomeDuplicate {
			existing, err := h.kube.BatchV1().Jobs(h.cfg.TargetNamespace).Get(ctx, res.JobName, metav1.GetOptions{})
			if err != nil {
				return Submission{}, fmt.Errorf("submit intent: read the existing job %s: %w", res.JobName, err)
			}
			if existing.Spec.ActiveDeadlineSeconds == nil {
				return Submission{}, fmt.Errorf("submit intent: the existing job %s has no activeDeadlineSeconds", res.JobName)
			}
			sub.ActiveDeadlineSeconds = *existing.Spec.ActiveDeadlineSeconds
			sub.Outcome = "duplicate"
		} else {
			sub.Outcome = "accepted"
		}
		return sub, nil
	case outcomeQueued:
		return Submission{}, fmt.Errorf("submit intent: the review is parked (%s), so there is no Job for the workflow to wait on: %w", res.Detail, ErrSubmissionParked)
	case outcomeRefused:
		return Submission{}, fmt.Errorf("submit intent: the review was refused by policy (%s)", res.ResetReason)
	case outcomeRateLimited:
		return Submission{}, fmt.Errorf("submit intent: the review was rate limited (%s)", res.ResetReason)
	default:
		return Submission{}, fmt.Errorf("submit intent: unknown outcome %d", res.Outcome)
	}
}
