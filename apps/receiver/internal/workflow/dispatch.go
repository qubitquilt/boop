package workflow

// Durable runner-initiated workflow dispatch (BOOP-570 / #1080).
//
// When an authenticated runner calls POST /api/runs/{id}/dispatch, the
// receiver enqueues a DispatchIntent on DispatchQueue with a
// deterministic workflow_id. DBOS guarantees idempotency on workflow_id
// and persists step checkpoints + parked receive state in Postgres so a
// dispatched workflow survives receiver restarts.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"

	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

const (
	// DispatchQueue is the partitioned DBOS queue for runner-dispatched
	// workflows. Partitioned by {tenant_id}/{owner}/{repo}.
	DispatchQueue = "dispatch"
	// DispatchWorkflowName is the DBOS workflow registration name shared
	// between enqueue and recovery.
	DispatchWorkflowName = "dispatch"
	// defaultDispatchTimeout is how long a dispatched workflow waits for
	// its terminal completion signal before timing out.
	defaultDispatchTimeout = 24 * time.Hour
)

// DispatchTerminalTopic returns the DBOS receive topic for a dispatched
// workflow's completion notification.
func DispatchTerminalTopic(workflowID string) string {
	return "dispatch-terminal:" + workflowID
}

// DispatchPartitionKey returns the DBOS queue partition key for a
// dispatch intent: {tenant_id}/{owner}/{repo} with lowercased repo
// coordinates.
func DispatchPartitionKey(intent webhook.DispatchIntent) string {
	return fmt.Sprintf("%s/%s/%s",
		intent.TenantID,
		strings.ToLower(intent.Owner),
		strings.ToLower(intent.Repo),
	)
}

// DispatchSubmission is the checkpointed output of step 1 in the
// dispatch workflow.
type DispatchSubmission struct {
	RunID   string `json:"run_id"`
	Outcome string `json:"outcome"`
}

// DispatchOutcome is the terminal return value of a dispatched workflow.
type DispatchOutcome struct {
	WorkflowID string `json:"workflow_id"`
	RunID      string `json:"run_id"`
	Status     string `json:"status"`
}

// DispatchExecutor runs step 1 of a dispatched workflow (e.g. launching
// a downstream Job or handing off to a specialized runner). A nil
// executor uses a default checkpointed acceptance step so the dispatch
// substrate works before BOOP-571–575 factory runners are wired.
type DispatchExecutor interface {
	ExecuteDispatch(ctx context.Context, intent webhook.DispatchIntent) (DispatchSubmission, error)
}

// DispatchRunner owns the durable dispatch workflow and its
// collaborators so DBOS recovery re-invokes the same closure after a
// receiver restart.
type DispatchRunner struct {
	executor       DispatchExecutor
	receiveTimeout time.Duration
	logger         *slog.Logger
}

// NewDispatchRunner builds the dispatch workflow's runner.
func NewDispatchRunner(exec DispatchExecutor) *DispatchRunner {
	return &DispatchRunner{
		executor:       exec,
		receiveTimeout: defaultDispatchTimeout,
		logger:         slog.Default(),
	}
}

func (r *DispatchRunner) timeout() time.Duration {
	if r.receiveTimeout > 0 {
		return r.receiveTimeout
	}
	return defaultDispatchTimeout
}

// Workflow returns the DBOS workflow function to register before launch.
func (r *DispatchRunner) Workflow() dbos.Workflow[webhook.DispatchIntent, DispatchOutcome] {
	return r.dispatch
}

func (r *DispatchRunner) dispatch(ctx dbos.Context, in webhook.DispatchIntent) (DispatchOutcome, error) {
	wfID, err := dbos.GetWorkflowID(ctx)
	if err != nil || wfID == "" {
		wfID = in.WorkflowID()
	}

	// Step 1: execute the dispatch handoff. Checkpointed by DBOS so a
	// receiver restart while parked on step 2 never re-executes step 1.
	sub, err := dbos.RunAsStep(ctx, func(ctx context.Context) (DispatchSubmission, error) {
		if r.executor == nil {
			return DispatchSubmission{
				RunID:   in.RunID(),
				Outcome: "accepted",
			}, nil
		}
		sub, err := r.executor.ExecuteDispatch(ctx, in)
		if err != nil {
			return DispatchSubmission{}, err
		}
		if sub.RunID == "" {
			sub.RunID = in.RunID()
		}
		return sub, nil
	}, dbos.WithStepName("execute-dispatch"))
	if err != nil {
		return DispatchOutcome{}, fmt.Errorf("execute dispatch: %w", err)
	}

	// Step 2: park on the completion topic until the downstream workflow
	// reports terminal status or the receiver shuts down for recovery.
	status, err := dbos.Recv[string](ctx, DispatchTerminalTopic(wfID), r.timeout())
	if err != nil {
		if ctx.Err() != nil {
			return DispatchOutcome{}, fmt.Errorf("wait for dispatch completion: %w", err)
		}
		return DispatchOutcome{}, fmt.Errorf("dispatch completion failed: %w", err)
	}
	parsedStatus, err := parseTerminalStatus(status)
	if err != nil {
		return DispatchOutcome{}, err
	}
	return DispatchOutcome{
		WorkflowID: wfID,
		RunID:      sub.RunID,
		Status:     string(parsedStatus),
	}, nil
}

// DispatchOptions returns the queue and workflow registrations the
// orchestrator applies at boot for runner-initiated dispatch (BOOP-570).
func DispatchOptions(exec DispatchExecutor) []Option {
	return dispatchOptionsWithRunner(NewDispatchRunner(exec))
}

func dispatchOptionsWithRunner(runner *DispatchRunner) []Option {
	return []Option{
		WithQueue(DispatchQueue, dbos.WithPartitionConcurrency(1)),
		WithWorkflow(runner.Workflow(), dbos.WithWorkflowName(DispatchWorkflowName)),
	}
}

// EnqueueDispatch enqueues a durable dispatch workflow on DispatchQueue
// with a deterministic workflow_id (BOOP-570).
//
// DBOS treats an enqueue with an existing workflow_id as idempotent:
// retrying the same dispatch request returns the existing workflow_id
// without starting a second workflow.
func (o *Orchestrator) EnqueueDispatch(_ context.Context, workflowID string, intent webhook.DispatchIntent) (string, error) {
	if o == nil || o.dbos == nil {
		return "", errors.New("the orchestrator is not running")
	}
	if workflowID == "" {
		workflowID = intent.WorkflowID()
	}
	handle, err := dbos.Enqueue[DispatchOutcome, webhook.DispatchIntent](o.dbos,
		DispatchQueue, DispatchWorkflowName, intent,
		dbos.WithEnqueueWorkflowID(workflowID),
		dbos.WithEnqueueQueuePartitionKey(DispatchPartitionKey(intent)),
	)
	if err != nil {
		return "", fmt.Errorf("enqueue dispatch workflow %s: %w", workflowID, err)
	}
	return handle.GetWorkflowID(), nil
}

// NotifyDispatchTerminal wakes a parked dispatch workflow by sending
// its terminal status on DispatchTerminalTopic(workflowID).
func (o *Orchestrator) NotifyDispatchTerminal(_ context.Context, workflowID, status string) error {
	if o == nil || o.dbos == nil {
		return errors.New("the orchestrator is not running")
	}
	if workflowID == "" {
		return errors.New("workflow id is required")
	}
	if err := dbos.Send(o.dbos, workflowID, status, DispatchTerminalTopic(workflowID)); err != nil {
		return fmt.Errorf("send terminal status %q to dispatch workflow %s: %w", status, workflowID, err)
	}
	return nil
}

var _ webhook.WorkflowDispatcher = (*Orchestrator)(nil)
