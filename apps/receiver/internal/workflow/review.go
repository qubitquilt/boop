package workflow

// The review workflow (BOOP-525).
//
// One workflow owns a review run. It submits the Job through the shared
// submit service, parks on a receive for the runner's terminal POST, and
// reconciles the terminal status when the POST arrives. The durable
// behaviour lives here rather than in a webhook request, so a receiver
// restart between the Job create and the terminal POST costs a resumed
// step instead of a lost run.
//
// The three steps are deliberately small. Step 1 calls the submit
// service, which owns the runs row -> Lease -> Job ordering. Step 2 is a
// DBOS receive on a topic derived from the run id. Step 3 records the
// terminal status and clears the pending review row — the workflow
// owns that clear, so a failed submit leaves the row in place.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

const (
	// ReviewQueue is the partitioned queue review workflows run on.
	// Its partition key is the tenant/repo pair; the registered
	// partition concurrency follows the working-tree mode (see the doc
	// on ReviewPartitionConcurrency and ADR-WORKFLOW-B-02).
	ReviewQueue = "review"
	// ReviewPartitionConcurrency is the maximum number of review
	// workflows per {tenant_id}/{owner}/{repo} partition in flight at
	// once. It is safe only with isolated working trees
	// (BOOP_REPO_MODE=isolated), where reviews share no checkout and
	// take no per-repo Lease; the tenant's concurrency budget still
	// bounds each tenant's total in-flight reviews.
	ReviewPartitionConcurrency = 10
	// ReviewWorkflowName is the name the workflow is registered under.
	// The queue runner looks a workflow up by this name, so it is the
	// one value the enqueue side and the registration side share.
	ReviewWorkflowName = "review"
	// terminalSlack is the time after the Job's activeDeadlineSeconds
	// that the receive still waits. The runner posts final telemetry
	// inside a five-minute grace after the deadline (jobTokenGrace in
	// webhook/jobtoken.go); the receive has to outlive that grace or
	// the terminal POST would arrive at a workflow that had already
	// timed out. It is slack on the Job's deadline, never a flat
	// timeout.
	terminalSlack = 5 * time.Minute
)

// TerminalTopic is the receive topic for a run's terminal POST.
//
// It is derived from the run id (the Job name) and nothing else, so the
// completion bridge can derive it from the run it is completing without
// carrying a separate routing value. The prefix keeps it out of the
// namespace of any other topic on the same DBOS context.
func TerminalTopic(runID string) string {
	return "review-terminal:" + runID
}

// ReceiveTimeout derives the terminal receive's timeout from the Job's
// activeDeadlineSeconds.
//
// A first review carries 1800, a re-review 2700, and a tenant or profile
// override replaces those; all of them are capped below the installation
// token's TTL. Adding the slack to whatever the Job was built with is
// what keeps this a derivation rather than a constant: a longer Job gets
// a longer wait without a code change here.
func ReceiveTimeout(activeDeadlineSeconds int64) time.Duration {
	return time.Duration(activeDeadlineSeconds)*time.Second + terminalSlack
}

// TerminalOutcome is the workflow's return value: the run and the
// terminal status the workflow reconciled.
type TerminalOutcome struct {
	RunID  string `json:"run_id"`
	Status string `json:"status"`
}

// SubmitEdge is the submit half of the workflow's bridge: the shared
// submit service's public edge. *webhook.Handler satisfies it.
type SubmitEdge interface {
	SubmitIntent(context.Context, webhook.ReviewIntent) (webhook.Submission, error)
}

// ReviewStore is the slice of the store the reconcile step uses.
//
// The workflow owns the terminal write and the pending-row clear, so it
// talks to the store directly rather than going back through an HTTP
// handler. *store.Store satisfies it; a recording fake satisfies it in a
// test. Keeping the interface to these three methods means the workflow
// cannot reach for an unrelated store write.
type ReviewStore interface {
	UpdateRunStatus(ctx context.Context, id string, status store.RunStatus, endedAt *time.Time, durationMS *int64, errMsg string) (store.Run, error)
	FinishLatestRunAttempt(ctx context.Context, runID, status string) error
	DeletePendingReview(ctx context.Context, owner, repo string, prNumber int, headSHA string) error
	// ParkedCleanup transitions a run for a parked submission (no Job
	// created) to StatusCanceled and frees its pending row. It is called
	// only in DBOS mode where the queue drain does not run; a parked
	// run in non-DBOS mode is left for the drain.
	ParkedCleanup(ctx context.Context, runID string, owner, repo string, prNumber int, headSHA string) error
}

// Runner holds the workflow's collaborators.
//
// The workflow is a method on Runner rather than a package function so
// the collaborators are captured in the registration closure. DBOS
// re-invokes that closure on recovery, and a recovered workflow must
// reach the same store and submit service as the one that parked.
type Runner struct {
	submit         SubmitEdge
	store          ReviewStore
	dbosMode       bool
	now            func() time.Time
	receiveTimeout func(activeDeadlineSeconds int64) time.Duration
	logger         *slog.Logger
}

// NewRunner builds the review workflow's runner.  dbosMode is the
// OrchestratorDBOS flag: when true the workflow cleans up a parked
// submission itself since the queue drain does not run.
func NewRunner(submit SubmitEdge, s ReviewStore, dbosMode bool) *Runner {
	return &Runner{
		submit:         submit,
		store:          s,
		dbosMode:       dbosMode,
		now:            time.Now,
		receiveTimeout: ReceiveTimeout,
		logger:         slog.Default(),
	}
}

func (r *Runner) log() *slog.Logger {
	if r.logger != nil {
		return r.logger
	}
	return slog.Default()
}

func (r *Runner) timeoutFor(activeDeadlineSeconds int64) time.Duration {
	if r.receiveTimeout != nil {
		return r.receiveTimeout(activeDeadlineSeconds)
	}
	return ReceiveTimeout(activeDeadlineSeconds)
}

// Workflow returns the function to register with DBOS.
func (r *Runner) Workflow() dbos.Workflow[webhook.ReviewIntent, TerminalOutcome] {
	return r.review
}

// review is the registered workflow. Steps 1 and 3 are steps; step 2 is
// a DBOS receive. Every step boundary is a durability boundary: a crash
// between them resumes the last checkpoint rather than redoing the run.
func (r *Runner) review(ctx dbos.Context, in webhook.ReviewIntent) (TerminalOutcome, error) {
	// Step 1: submit through the shared service. A re-run after a crash
	// finds the Job already there; the service reports that as a
	// duplicate and this step treats it as success.
	sub, err := dbos.RunAsStep(ctx, func(ctx context.Context) (webhook.Submission, error) {
		sub, err := r.submit.SubmitIntent(ctx, in)
		if err != nil {
			return webhook.Submission{}, err
		}
		// A duplicate means the Job exists, which is exactly the success a
		// re-run after a crash needs. Only a submit with no Job is a failure.
		switch sub.Outcome {
		case "accepted", "duplicate":
		default:
			// Failing here leaves the pending row for the queue drain.
			return webhook.Submission{}, fmt.Errorf("unexpected outcome %q", sub.Outcome)
		}
		if sub.JobName == "" {
			return webhook.Submission{}, errors.New("the service returned no run id")
		}
		return sub, nil
	}, dbos.WithStepName("submit-review-job"))
	if err != nil {
		if errors.Is(err, webhook.ErrSubmissionParked) {
			// A held per-repo Lease, the tenant's concurrency budget,
			// or same-stack serialization parked the review in
			// pr_pending_reviews. There is no Job to wait on and no
			// submit failure to project. In DBOS mode the queue drain
			// does not run, so transition the run to canceled and free
			// the pending row. In non-DBOS mode the drain handles it.
			// Always log the park so it is observable.
			r.log().Info("workflow: submission parked; cleaning up the parked run",
				"run", in.JobName(), "err", err)
			if r.dbosMode {
				if _, parkErr := dbos.RunAsStep(ctx, func(ctx context.Context) (bool, error) {
					return true, r.store.ParkedCleanup(ctx, in.JobName(), in.Owner, in.Repo, in.PRNumber, in.HeadSHA)
				}, dbos.WithStepName("parked-cleanup")); parkErr != nil {
					r.log().Warn("workflow: parked cleanup failed",
						"run", in.JobName(), "park_err", parkErr)
				}
			}
			return TerminalOutcome{}, nil
		}
		// Project submit failure only when the workflow is active (not
		// during a receiver shutdown/drain). Leaves pr_pending_reviews
		// intact so a coalesced push is not lost.
		if ctx.Err() == nil {
			if _, projErr := dbos.RunAsStep(ctx, func(ctx context.Context) (bool, error) {
				return true, r.projectSubmitFailure(ctx, in, fmt.Sprintf("submit the review job: %v", err))
			}, dbos.WithStepName("project-submit-failure")); projErr != nil {
				r.log().Warn("workflow: project submit failure status failed",
					"run", in.JobName(), "submit_err", err, "proj_err", projErr)
				return TerminalOutcome{}, fmt.Errorf("submit the review job (%w); project failure: %v", err, projErr)
			}
		}
		return TerminalOutcome{}, fmt.Errorf("submit the review job: %w", err)
	}

	// BOOP-529: project running into runs in its own step after the Job
	// has been accepted so a transient store error never fails step 1 or
	// triggers project-submit-failure against a live Job. UpdateRunStatus
	// stamps started_at on the first running transition and refuses to
	// regress an already-terminal run on crash recovery.
	if _, projErr := dbos.RunAsStep(ctx, func(ctx context.Context) (bool, error) {
		if _, err := r.store.UpdateRunStatus(ctx, sub.JobName, store.StatusRunning, nil, nil, ""); err != nil && !errors.Is(err, store.ErrUnknownRun) {
			return false, fmt.Errorf("project running status: %w", err)
		}
		return true, nil
	}, dbos.WithStepName("project-running")); projErr != nil {
		r.log().Warn("workflow: project running status failed; continuing to wait for live job",
			"run", sub.JobName, "err", projErr)
	}

	// Step 2: wait on the terminal POST. The topic is derived from the
	// run id the submit service named, and the timeout from the Job's
	// own activeDeadlineSeconds plus slack. While the Job is actively
	// executing, runs.status stays running.
	timeout := r.timeoutFor(sub.ActiveDeadlineSeconds)
	message, err := dbos.Recv[string](ctx,
		TerminalTopic(sub.JobName),
		timeout,
	)
	if err != nil {
		// A receiver shutdown or drain cancels ctx while the Job is still
		// running. Leave runs.status untouched so the restarted receiver
		// resumes waiting on the same receive.
		if ctx.Err() != nil {
			return TerminalOutcome{}, fmt.Errorf("wait for the terminal POST: %w", err)
		}
		// ReceiveTimeout expired or recv failed while active: project
		// failed with an error message matching the actual cause so the
		// run does not remain stuck in running.
		recvErrMsg := fmt.Sprintf("failed waiting for review completion: %v", err)
		if errors.Is(err, context.DeadlineExceeded) {
			recvErrMsg = fmt.Sprintf("timed out waiting for review completion after %s", timeout)
		}
		if _, projErr := dbos.RunAsStep(ctx, func(ctx context.Context) (bool, error) {
			return true, r.reconcile(ctx, in, store.StatusFailed, recvErrMsg)
		}, dbos.WithStepName("reconcile-terminal")); projErr != nil {
			return TerminalOutcome{}, fmt.Errorf("wait for the terminal POST (%w); reconcile failure: %v", err, projErr)
		}
		return TerminalOutcome{}, fmt.Errorf("wait for the terminal POST: %w", err)
	}
	status, err := parseTerminalStatus(message)
	if err != nil {
		return TerminalOutcome{}, err
	}

	// Step 3: reconcile. The pending-row clear is inside the step, so
	// it is checkpointed with the status write: a crash between them
	// re-runs both rather than clearing one and losing the other.
	_, err = dbos.RunAsStep(ctx, func(ctx context.Context) (bool, error) {
		return true, r.reconcile(ctx, in, status, "")
	}, dbos.WithStepName("reconcile-terminal"))
	if err != nil {
		return TerminalOutcome{}, fmt.Errorf("reconcile the terminal status: %w", err)
	}
	return TerminalOutcome{RunID: sub.JobName, Status: string(status)}, nil
}

// parseTerminalStatus verifies the terminal POST is a status this
// workflow reconciles. An empty, unknown, or non-terminal message fails
// closed: recording it as a terminal state would end a run the runner
// never finished.
func parseTerminalStatus(message string) (store.RunStatus, error) {
	switch strings.ToLower(strings.TrimSpace(message)) {
	case string(store.StatusSucceeded), "done":
		return store.StatusSucceeded, nil
	case string(store.StatusFailed):
		return store.StatusFailed, nil
	case string(store.StatusCanceled):
		return store.StatusCanceled, nil
	default:
		return "", fmt.Errorf("the terminal POST carried %q, which is not a terminal status", message)
	}
}

// projectSubmitFailure records a failed terminal status when step 1
// fails before a Job is created. It deliberately leaves
// pr_pending_reviews intact so a coalesced push is not lost.
func (r *Runner) projectSubmitFailure(ctx context.Context, in webhook.ReviewIntent, errMsg string) error {
	now := r.now().UTC()
	if _, err := r.store.UpdateRunStatus(ctx, in.JobName(), store.StatusFailed, &now, nil, errMsg); err != nil && !errors.Is(err, store.ErrUnknownRun) {
		return fmt.Errorf("record submit failure: %w", err)
	}
	return nil
}

// reconcile records the terminal status and clears the pending review
// row the workflow owns.
//
// The clear is head-guarded by the run's checkout SHA: a newer push that
// replaced the pending row while the review ran must survive for the
// follow-up. A failed submit never reaches this method, so the pending
// row is left exactly where the submit found it.
func (r *Runner) reconcile(ctx context.Context, in webhook.ReviewIntent, status store.RunStatus, errMsg string) error {
	now := r.now().UTC()
	updated, err := r.store.UpdateRunStatus(ctx, in.JobName(), status, &now, nil, errMsg)
	if err != nil {
		return fmt.Errorf("record the terminal status: %w", err)
	}
	// If the store preserved an already-canceled run against a late
	// succeeded/failed write, leave the attempt status untouched.
	if updated.Status != store.StatusCanceled || status == store.StatusCanceled {
		attempt := store.RunAttemptFailed
		if status == store.StatusSucceeded {
			attempt = store.RunAttemptPassed
		}
		if err := r.store.FinishLatestRunAttempt(ctx, in.JobName(), attempt); err != nil {
			return fmt.Errorf("finish the review attempt: %w", err)
		}
	}
	if err := r.store.DeletePendingReview(ctx, in.Owner, in.Repo, in.PRNumber, in.HeadSHA); err != nil {
		return fmt.Errorf("clear the pending review: %w", err)
	}
	return nil
}

// ReviewOptions returns the queue and workflow registrations the
// orchestrator applies at boot.
//
// The registrations are options because they have to happen before the
// launch (see Orchestrator's Option). A workflow recovered at boot needs
// its definition already registered.
//
// repoMode is the working-tree mode from webhook.Config: shared mode
// registers partition concurrency 1 because the per-repo Lease
// serializes Job creation over the shared checkout; isolated mode
// registers ReviewPartitionConcurrency. extraQueueOptions is a narrow
// seam for queue polling settings in tests.  dbosMode is the
// OrchestratorDBOS flag: when true the workflow cleans up a parked
// submission itself since the queue drain does not run.
func ReviewOptions(submit SubmitEdge, s ReviewStore, repoMode string, dbosMode bool, extraQueueOptions ...dbos.QueueOption) []Option {
	return reviewOptionsWithRunner(NewRunner(submit, s, dbosMode), repoMode, extraQueueOptions...)
}

func reviewOptionsWithRunner(runner *Runner, repoMode string, extraQueueOptions ...dbos.QueueOption) []Option {
	concurrency := 1
	if webhook.IsIsolatedMode(repoMode) {
		concurrency = ReviewPartitionConcurrency
	}
	queueOpts := append([]dbos.QueueOption{dbos.WithPartitionConcurrency(concurrency)}, extraQueueOptions...)
	return []Option{
		WithQueue(ReviewQueue, queueOpts...),
		WithWorkflow(runner.Workflow(), dbos.WithWorkflowName(ReviewWorkflowName)),
	}
}

// ReviewPartitionKey returns the DBOS queue partition key for a review
// intent: {tenant_id}/{owner}/{repo} with lowercased repository
// coordinates (BOOP-526). Partition concurrency on ReviewQueue bounds
// how many reviews of the same repository run at once per tenant.
func ReviewPartitionKey(intent webhook.ReviewIntent) string {
	return fmt.Sprintf("%s/%s/%s",
		intent.TenantID,
		strings.ToLower(intent.Owner),
		strings.ToLower(intent.Repo),
	)
}

// EnqueueReview enqueues a durable review workflow on ReviewQueue,
// partitioned by {tenant_id}/{owner}/{repo}, with a deterministic
// workflow_id (BOOP-526).
//
// DBOS treats an enqueue with an existing workflow_id as idempotent: a
// redelivery or retry with the same workflow_id returns the existing
// workflow handle rather than starting a second workflow.
func (o *Orchestrator) EnqueueReview(_ context.Context, workflowID string, intent webhook.ReviewIntent) (string, error) {
	if o == nil || o.dbos == nil {
		return "", errors.New("the orchestrator is not running")
	}
	if workflowID == "" {
		workflowID = intent.WorkflowID()
	}
	handle, err := dbos.Enqueue[TerminalOutcome, webhook.ReviewIntent](o.dbos,
		ReviewQueue, ReviewWorkflowName, intent,
		dbos.WithEnqueueWorkflowID(workflowID),
		dbos.WithEnqueueQueuePartitionKey(ReviewPartitionKey(intent)),
	)
	if err != nil {
		return "", fmt.Errorf("enqueue review workflow %s: %w", workflowID, err)
	}
	return handle.GetWorkflowID(), nil
}

// CancelReview cancels a run's durable review workflow (#1602).
//
// A canceled run's workflow is still parked on its terminal receive, and
// ReviewQueue runs up to the mode's partition concurrency (1 in shared
// mode, ReviewPartitionConcurrency in isolated mode) per tenant/repo
// partition: until the workflow is canceled, it occupies one of those
// slots, whatever the run row or the Lease says.
//
// DBOS cancels a running or enqueued workflow by setting its status to
// CANCELLED and keeps its queue and partition key. A workflow that
// already completed, or never existed, is reported as
// webhook.ErrReviewWorkflowNotFound; any other error is a failure to
// reach DBOS or a failed cancel. The context is accepted for the seam
// but does not bound the call: dbos.CancelWorkflow takes no caller
// context.
func (o *Orchestrator) CancelReview(_ context.Context, workflowID string) error {
	if o == nil || o.dbos == nil {
		return errors.New("the orchestrator is not running")
	}
	if workflowID == "" {
		return errors.New("workflow id is required")
	}
	if err := dbos.CancelWorkflow(o.dbos, workflowID); err != nil {
		if errors.Is(err, dbos.ErrNonExistentWorkflow) {
			return fmt.Errorf("review workflow %s: %w", workflowID, webhook.ErrReviewWorkflowNotFound)
		}
		return fmt.Errorf("cancel review workflow %s: %w", workflowID, err)
	}
	return nil
}

// NotifyRunTerminal wakes a parked review workflow by sending its
// terminal status on TerminalTopic(runID) (BOOP-527).
//
// Callers treat errors (such as a workflow that already completed or
// no longer exists) as logged no-ops so the runner's terminal POST
// still returns 204.
func (o *Orchestrator) NotifyRunTerminal(_ context.Context, workflowID, runID string, status store.RunStatus) error {
	if o == nil || o.dbos == nil {
		return errors.New("the orchestrator is not running")
	}
	if workflowID == "" {
		return errors.New("workflow id is required")
	}
	if err := dbos.Send(o.dbos, workflowID, string(status), TerminalTopic(runID)); err != nil {
		return fmt.Errorf("send terminal status %q to workflow %s (run %s): %w", status, workflowID, runID, err)
	}
	return nil
}

var (
	_ webhook.ReviewEnqueuer   = (*Orchestrator)(nil)
	_ webhook.WorkflowNotifier = (*Orchestrator)(nil)
)
