package workflow

// BOOP-525: the crash the durable substrate exists for. A child process
// runs the review workflow, creates the Job in step 1, and dies before
// the step can checkpoint. A fresh process on the same application
// version re-runs the step, finds the Job already there, and finishes
// when the terminal POST arrives. There is exactly one Job throughout.
//
// This mirrors the spike's check 3 (BOOP-521) at the workflow level. It
// needs only Postgres, never a cluster Job or an HTTP handler.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"
	_ "github.com/jackc/pgx/v5/stdlib"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

const (
	boop525CrashExitCode = 9
	boop525CrashDSNEnv   = "BOOP525_CRASH_DSN"
	boop525CrashWorkflow = "review-boop525-crash"
)

// crashSubmitEdge models the shared submit service's durable side
// effect: insert the Job row once, count every attempt, and treat an
// existing row as success. When crash is set it dies after the insert,
// inside the step, before DBOS can checkpoint the step's output.
type crashSubmitEdge struct {
	db    *sql.DB
	crash bool
}

func (c *crashSubmitEdge) SubmitIntent(ctx context.Context, intent webhook.ReviewIntent) (webhook.Submission, error) {
	name := intent.JobName()
	if _, err := c.db.ExecContext(ctx,
		`INSERT INTO crash_attempts (job_name, attempted_at) VALUES ($1, now())`, name); err != nil {
		return webhook.Submission{}, fmt.Errorf("record the submit attempt: %w", err)
	}
	var exists bool
	if err := c.db.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM crash_jobs WHERE job_name = $1)`, name).Scan(&exists); err != nil {
		return webhook.Submission{}, fmt.Errorf("look the job up: %w", err)
	}
	outcome := "accepted"
	if exists {
		outcome = "duplicate"
	} else {
		if _, err := c.db.ExecContext(ctx,
			`INSERT INTO crash_jobs (job_name) VALUES ($1)`, name); err != nil {
			// A concurrent attempt may win the unique index; that is
			// the Job existing, which is success.
			if !strings.Contains(err.Error(), "duplicate key") {
				return webhook.Submission{}, fmt.Errorf("create the job: %w", err)
			}
			outcome = "duplicate"
		}
	}
	if c.crash {
		os.Exit(boop525CrashExitCode)
	}
	return webhook.Submission{JobName: name, Outcome: outcome, ActiveDeadlineSeconds: 1800}, nil
}

// noopReviewStore is enough for the child: it dies in step 1 and never
// reaches reconcile.
type noopReviewStore struct{}

func (noopReviewStore) UpdateRunStatus(context.Context, string, store.RunStatus, *time.Time, *int64, string) (store.Run, error) {
	return store.Run{}, nil
}
func (noopReviewStore) FinishLatestRunAttempt(context.Context, string, string) error { return nil }
func (noopReviewStore) DeletePendingReview(context.Context, string, string, int, string) error {
	return nil
}
func (noopReviewStore) ParkedCleanup(context.Context, string, string, string, int, string) error {
	return nil
}

// TestBOOP525CrashChild is the process that dies mid-step. It only runs
// when the parent asks for it through the environment.
func TestBOOP525CrashChild(t *testing.T) {
	dsn := os.Getenv(boop525CrashDSNEnv)
	if dsn == "" {
		t.Skip("the crash child only runs when the parent asks for it")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open the pool: %v", err)
	}
	defer db.Close()

	orchestrator, err := New(context.Background(), FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		ReviewOptions(&crashSubmitEdge{db: db, crash: true}, noopReviewStore{}, webhook.RepoModeShared, false)...)
	if err != nil {
		t.Fatalf("launch the child orchestrator: %v", err)
	}
	defer func() { _ = orchestrator.Shutdown(context.Background(), 5*time.Second) }()

	intent := reviewIntentForTest()
	handle, err := dbos.Enqueue[TerminalOutcome, webhook.ReviewIntent](orchestrator.DBOS(),
		ReviewQueue, ReviewWorkflowName, intent,
		dbos.WithEnqueueWorkflowID(boop525CrashWorkflow),
		dbos.WithEnqueueQueuePartitionKey(intent.TenantID+"/"+intent.Repo),
	)
	if err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	// The step kills this process before this returns.
	_, _ = handle.GetResult(dbos.WithHandleTimeout(20 * time.Second))
	t.Fatal("the crash child was supposed to die inside the step")
}

// TestBOOP525_CrashBetweenJobCreateAndCheckpointLeavesOneJob is the
// parent: it kills a child mid-step, verifies the orphaned Job, restarts
// the workflow in a fresh process, and checks both the single Job and
// the re-run of the uncheckpointed step.
func TestBOOP525_CrashBetweenJobCreateAndCheckpointLeavesOneJob(t *testing.T) {
	ctx := context.Background()
	dsn := scratchDatabase(t)
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open the pool: %v", err)
	}
	defer db.Close()
	for _, ddl := range []string{
		`CREATE TABLE crash_jobs (job_name text PRIMARY KEY)`,
		`CREATE TABLE crash_attempts (job_name text, attempted_at timestamptz)`,
	} {
		if _, err := db.ExecContext(ctx, ddl); err != nil {
			t.Fatalf("create the scratch table: %v", err)
		}
	}

	child := exec.Command(os.Args[0], "-test.run=TestBOOP525CrashChild", "-test.v")
	child.Env = append(os.Environ(), boop525CrashDSNEnv+"="+dsn)
	out, err := child.CombinedOutput()
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		t.Fatalf("the crash child failed to run: %v\n%s", err, out)
	}
	if exitErr.ExitCode() != boop525CrashExitCode {
		t.Fatalf("the child exited %d, want %d (the crash inside the step)\n%s",
			exitErr.ExitCode(), boop525CrashExitCode, out)
	}
	assertCounts(t, db, 1, 1, "after the crash")

	// The receiver comes back under the same application version. The
	// submit edge is the one a normal process has: the Job exists, so a
	// re-run of step 1 absorbs the duplicate.
	intent := reviewIntentForTest()
	restartSubmit := &crashSubmitEdge{db: db, crash: false}
	orchestrator, err := New(ctx, FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		ReviewOptions(restartSubmit, newRecordingStore(), webhook.RepoModeShared, false)...)
	if err != nil {
		t.Fatalf("launch the restarted orchestrator: %v", err)
	}
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	if _, err := dbos.Enqueue[TerminalOutcome, webhook.ReviewIntent](orchestrator.DBOS(),
		ReviewQueue, ReviewWorkflowName, intent,
		dbos.WithEnqueueWorkflowID(boop525CrashWorkflow),
		dbos.WithEnqueueQueuePartitionKey(intent.TenantID+"/"+intent.Repo),
	); err != nil {
		t.Fatalf("re-enqueue the recovered workflow: %v", err)
	}
	if err := dbos.Send(orchestrator.DBOS(), boop525CrashWorkflow, "succeeded", TerminalTopic(intent.JobName())); err != nil {
		t.Fatalf("send the terminal status: %v", err)
	}
	handle, err := dbos.RetrieveWorkflow[TerminalOutcome](orchestrator.DBOS(), boop525CrashWorkflow)
	if err != nil {
		t.Fatalf("address the recovered workflow: %v", err)
	}
	result, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("the recovered workflow did not finish: %v", err)
	}
	if result.RunID != intent.JobName() || result.Status != string(store.StatusSucceeded) {
		t.Errorf("outcome = %+v, want %s/succeeded", result, intent.JobName())
	}
	// One Job, two step attempts: the crash left the step uncheckpointed
	// and the restart re-ran it once, absorbing the duplicate.
	assertCounts(t, db, 1, 2, "after the restart")
}

func assertCounts(t *testing.T, db *sql.DB, jobs, attempts int, phase string) {
	t.Helper()
	var gotJobs, gotAttempts int
	if err := db.QueryRow(`SELECT count(*) FROM crash_jobs`).Scan(&gotJobs); err != nil {
		t.Fatalf("count jobs %s: %v", phase, err)
	}
	if err := db.QueryRow(`SELECT count(*) FROM crash_attempts`).Scan(&gotAttempts); err != nil {
		t.Fatalf("count attempts %s: %v", phase, err)
	}
	if gotJobs != jobs || gotAttempts != attempts {
		t.Errorf("%s: jobs = %d, attempts = %d, want %d/%d", phase, gotJobs, gotAttempts, jobs, attempts)
	}
}
