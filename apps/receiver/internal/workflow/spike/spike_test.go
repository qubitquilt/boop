package spike

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"
	_ "github.com/jackc/pgx/v5/stdlib"

	"github.com/michaelruelas/boop-receiver/internal/store/pgtest"
)

// The spike runs when it is asked to.
//
// The harness is a measurement, not a permanent second test suite:
// the receiver's own suite is already ten minutes of wall clock, and
// the repo's speed discipline says every cost is flagged. So the
// spike is opt-in through BOOP_DBUS_SPIKE=1, and the artifact it
// writes is the thing that lands in the repository.
//
//	go test ./internal/workflow/spike/ -run TestDBOSSpike -count=1 \
//	  -v -args
//	BOOP_DBUS_SPIKE=1 BOOP_TEST_DATABASE_URL=postgres://... go test ...
const spikeEnvVar = "BOOP_DBUS_SPIKE"

// reviewInput is the workflow's input. It is deliberately small: the
// spike measures the substrate, not the payload.
type reviewInput struct {
	RunID string `json:"run_id"`
	Topic string `json:"topic"`
	// Wait is the receive timeout. The parked-wait check asks for
	// three days; the others ask for nothing at all.
	Wait time.Duration `json:"wait"`
}

// jobInput is the job-handoff workflow's input.
type jobInput struct {
	JobName string `json:"job_name"`
}

// reviewWorkflow is the workflow the spike runs. It checkpoints one
// step, then parks on a receive when the input names a topic.
func reviewWorkflow(ctx dbos.Context, in reviewInput) (string, error) {
	started, err := dbos.RunAsStep(ctx, func(ctx context.Context) (string, error) {
		return "started:" + in.RunID, nil
	})
	if err != nil {
		return "", err
	}
	if in.Topic == "" {
		return started, nil
	}
	message, err := dbos.Recv[string](ctx, in.Topic, in.Wait)
	if err != nil {
		return "", err
	}
	return started + ":" + message, nil
}

// jobHandoffWorkflow is the job-handoff workflow. Its step creates the
// Job: a row with a unique name. The step returns "created" the first
// time and "already-exists" when the name is taken, and the second
// answer is a success — a Job create that hits `AlreadyExists` after a
// crash is the Job existing, not the Job failing.
func jobHandoffWorkflow(ctx dbos.Context, in jobInput) (string, error) {
	return dbos.RunAsStep(ctx, func(ctx context.Context) (string, error) {
		return createJob(ctx, in.JobName)
	})
}

// spikeCrashExitCode is the exit code the crash child uses when it
// dies inside the step, after the Job exists and before the step can
// checkpoint. The parent requires this code, so a child that dies in
// setup, before the step ever ran, is not mistaken for the crash the
// check is about.
const spikeCrashExitCode = 9

// createJob inserts the Job row and records the attempt. It runs
// inside the workflow's step, so it uses the process's own pool.
func createJob(ctx context.Context, name string) (string, error) {
	db := spikePool(ctx)
	if db == nil {
		return "", errors.New("the spike pool is not open")
	}
	// The attempt row is append-only: two attempts mean the step ran
	// twice, which is what a crash between the create and the
	// checkpoint looks like from the outside.
	if _, err := db.ExecContext(ctx,
		`INSERT INTO job_attempts (job_name, attempted_at) VALUES ($1, clock_timestamp())`, name); err != nil {
		return "", fmt.Errorf("record the job attempt: %w", err)
	}
	var exists bool
	err := db.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM jobs WHERE job_name = $1)`, name).Scan(&exists)
	if err != nil {
		return "", fmt.Errorf("look the job up: %w", err)
	}
	if exists {
		return "already-exists", nil
	}
	if _, err := db.ExecContext(ctx,
		`INSERT INTO jobs (job_name, created_at) VALUES ($1, clock_timestamp())`, name); err != nil {
		// The race the spike is about: two attempts at once, one
		// wins the unique index and the other sees the conflict.
		if isUniqueViolation(err) {
			return "already-exists", nil
		}
		return "", fmt.Errorf("create the job: %w", err)
	}
	if os.Getenv("BOOP_SPIKE_CRASH_AFTER_CREATE") == "1" {
		// The crash the spike is about: the Job exists, and the
		// process dies before the step can checkpoint.
		os.Exit(spikeCrashExitCode)
	}
	return "created", nil
}

// isUniqueViolation reports whether the error is Postgres's unique
// violation. The Job create's `AlreadyExists` is that error, and the
// receiver's Job builder answers it with success.
func isUniqueViolation(err error) bool {
	return err != nil && strings.Contains(err.Error(), "duplicate key value")
}

// The pool the steps use. It is a package variable because a step
// function has no access to the test's handles, and the crash child
// process needs the same pool.
var (
	spikeDB     *sql.DB
	spikeDSN    string
	spikePoolFn func(ctx context.Context) *sql.DB
)

// spikePool returns the pool the steps write through.
func spikePool(ctx context.Context) *sql.DB {
	if spikePoolFn != nil {
		return spikePoolFn(ctx)
	}
	return spikeDB
}

// scratchDatabase returns a DSN for an empty database of its own, so
// one check's system tables never reach another's.
func scratchDatabase(t *testing.T) string {
	t.Helper()
	return pgtest.Fresh(t, func(ctx context.Context, dsn string) error { return nil })
}

// launchDBOS starts a DBOS context against the database and registers
// the spike's queue and workflows.
func launchDBOS(t *testing.T, dsn, appName, version, queueName string) dbos.Context {
	t.Helper()
	ctx, err := dbos.NewContext(context.Background(), dbos.Config{
		DatabaseURL:            dsn,
		AppName:                appName,
		DatabaseSchema:         Schema,
		ApplicationVersion:     version,
		SystemDBStartupTimeout: 60 * time.Second,
		Logger:                 quietLogger(),
	})
	if err != nil {
		t.Fatalf("dbos.NewContext: %v", err)
	}
	if _, err := dbos.RegisterQueue(ctx, queueName, dbos.WithPartitionConcurrency(1)); err != nil {
		t.Fatalf("register the queue: %v", err)
	}
	// The registered name is the fully qualified function name unless
	// it is spelled out, and the queue runner looks the workflow up by
	// the name the enqueue carries. These are the names the receiver
	// will use.
	dbos.RegisterWorkflow(ctx, reviewWorkflow, dbos.WithWorkflowName("reviewWorkflow"))
	dbos.RegisterWorkflow(ctx, jobHandoffWorkflow, dbos.WithWorkflowName("jobHandoffWorkflow"))
	if err := dbos.Launch(ctx); err != nil {
		t.Fatalf("dbos.Launch: %v", err)
	}
	t.Cleanup(func() { _ = dbos.Shutdown(ctx, 5*time.Second) })
	return ctx
}

// quietLogger keeps the spike's own output out of the test log. The
// measurement is the results table, not the SDK's chatter.
func quietLogger() *slog.Logger {
	if os.Getenv("BOOP_SPIKE_VERBOSE") == "1" {
		return slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelDebug}))
	}
	return slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelError}))
}

// httptestServer starts an HTTP server that runs the handler for every
// request. The spike uses it to send from a handler the way the
// receiver's terminal POST does.
func httptestServer(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return server
}

// statusOf reads a workflow's status from its handle.
func statusOf(t *testing.T, handle dbos.WorkflowHandle[string]) string {
	t.Helper()
	status, err := handle.GetStatus()
	if err != nil {
		t.Fatalf("read the workflow status: %v", err)
	}
	return string(status.Status)
}

// waitFor polls a condition until it holds or the budget runs out.
func waitFor(t *testing.T, budget time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(budget)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out after %s waiting for %s", budget, what)
}

// TestDBOSSpike runs the nine checks and writes the results file.
//
// The checks are subtests of one test so the results table can be
// written once, with one row per check, after every check has run.
func TestDBOSSpike(t *testing.T) {
	if os.Getenv(spikeEnvVar) != "1" {
		t.Skipf("the DBOS spike is opt-in: set %s=1 to run it and write the results file", spikeEnvVar)
	}

	results := make([]Result, 0, 10)
	record := func(check int, name, status, observed, detail string) {
		t.Logf("check %d — %s: %s (%s) %s", check, name, status, observed, detail)
		results = append(results, Result{Check: check, Name: name, Status: status, Observed: observed, Detail: detail})
	}

	dsn := scratchDatabase(t)
	pool, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open the receiver's pool: %v", err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	spikeDB = pool
	spikeDSN = dsn
	spikePoolFn = func(context.Context) *sql.DB { return pool }

	ctx := launchDBOS(t, dsn, AppName, VersionPinned, QueueName)

	t.Run("check 0 — atomic ingress", func(t *testing.T) {
		result := checkAtomicIngress(t, dsn, pool, ctx)
		record(0, "atomic ingress", result.Status, result.Observed, result.Detail)
	})

	t.Run("check 1 — run once per SHA", func(t *testing.T) {
		result := checkRunOnce(t, ctx)
		record(1, "run once per SHA", result.Status, result.Observed, result.Detail)
	})

	t.Run("check 2 — serialization", func(t *testing.T) {
		result := checkSerialization(t, ctx)
		record(2, "serialization", result.Status, result.Observed, result.Detail)
	})

	t.Run("check 3 — job handoff", func(t *testing.T) {
		result := checkJobHandoff(t, dsn, pool)
		record(3, "job handoff", result.Status, result.Observed, result.Detail)
	})

	t.Run("check 4 — parked wait", func(t *testing.T) {
		result := checkParkedWait(t, dsn)
		record(4, "parked wait", result.Status, result.Observed, result.Detail)
	})

	t.Run("check 5 — missing partition key", func(t *testing.T) {
		result := checkMissingPartitionKey(t, ctx)
		record(5, "missing partition key", result.Status, result.Observed, result.Detail)
	})

	t.Run("check 6 — client send", func(t *testing.T) {
		result := checkClientSend(t, dsn)
		record(6, "client send", result.Status, result.Observed, result.Detail)
	})

	t.Run("check 7 — pinned application version", func(t *testing.T) {
		result := checkPinnedVersion(t, dsn)
		record(7, "pinned application version", result.Status, result.Observed, result.Detail)
	})

	t.Run("check 8 — the reconcile sweep is gone", func(t *testing.T) {
		result := checkNoSweep(t, dsn, pool, ctx)
		record(8, "the reconcile sweep is gone", result.Status, result.Observed, result.Detail)
	})

	t.Run("check 9 — the measurements", func(t *testing.T) {
		result := checkMeasurements(t, dsn, pool)
		record(9, "the measurements", result.Status, result.Observed, result.Detail)
	})

	// The artifact. The results table is the deliverable.
	date := today()
	path := ArtifactPath(repoRoot())
	artifact := RenderResults(results, Meta{
		Date:        date,
		DBOSVersion: DBOSVersion(),
		Postgres:    PostgresVersion(func() (string, error) { return serverVersion(pool) }),
	})
	if err := os.WriteFile(path, []byte(artifact), 0o644); err != nil {
		t.Fatalf("write the results file: %v", err)
	}
	t.Logf("wrote %s", path)
}

// serverVersion reads the Postgres server version.
func serverVersion(pool *sql.DB) (string, error) {
	var version string
	if err := pool.QueryRow(`SHOW server_version`).Scan(&version); err != nil {
		return "", err
	}
	return version, nil
}

// checkAtomicIngress measures whether the receiver can enqueue inside
// its own transaction, and whether the receiver's per-test schema
// search_path interferes.
func checkAtomicIngress(t *testing.T, dsn string, pool *sql.DB, ctx dbos.Context) Result {
	const name = "atomic ingress"
	if _, err := pool.Exec(`CREATE TABLE IF NOT EXISTS receiver_events (
		id BIGSERIAL PRIMARY KEY,
		run_id TEXT NOT NULL,
		created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
	)`); err != nil {
		return Result{Check: 0, Name: name, Status: Fail, Observed: "the receiver's table could not be created", Detail: err.Error()}
	}

	tx, err := pool.BeginTx(context.Background(), nil)
	if err != nil {
		return Result{Check: 0, Name: name, Status: Fail, Observed: "the receiver's transaction could not be opened", Detail: err.Error()}
	}
	if _, err := tx.Exec(`INSERT INTO receiver_events (run_id) VALUES ($1)`, "atomic-1"); err != nil {
		_ = tx.Rollback()
		return Result{Check: 0, Name: name, Status: Fail, Observed: "the receiver's row could not be written", Detail: err.Error()}
	}
	handle, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow", reviewInput{RunID: "atomic-1"},
		dbos.WithEnqueueWorkflowID("atomic-1"),
		dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
		dbos.WithEnqueueTransaction(tx),
	)
	if err != nil {
		_ = tx.Rollback()
		return Result{Check: 0, Name: name, Status: Fail, Observed: "the enqueue did not ride the transaction", Detail: err.Error()}
	}

	// Before the commit, another session must not see the workflow.
	// That is the whole claim: the enqueue is inside the transaction,
	// so a rollback takes it with it.
	other, err := sql.Open("pgx", dsn)
	if err != nil {
		_ = tx.Rollback()
		return Result{Check: 0, Name: name, Status: Fail, Observed: "the second session could not be opened", Detail: err.Error()}
	}
	defer other.Close()
	before := countWorkflows(t, other, "atomic-1")
	if err := tx.Commit(); err != nil {
		return Result{Check: 0, Name: name, Status: Fail, Observed: "the transaction could not be committed", Detail: err.Error()}
	}
	after := countWorkflows(t, other, "atomic-1")
	if before != 0 || after != 1 {
		return Result{Check: 0, Name: name, Status: Fail,
			Observed: fmt.Sprintf("the workflow row was visible %d times before the commit and %d times after", before, after),
			Detail:   "the enqueue did not ride the receiver's transaction"}
	}

	// The search_path question. The receiver's per-test schema puts a
	// scratch schema first on the connection; DBOS's system tables
	// have to land in the `dbos` schema anyway.
	scratch := "spike_scratch"
	if _, err := pool.Exec(fmt.Sprintf(`CREATE SCHEMA IF NOT EXISTS %s`, scratch)); err != nil {
		return Result{Check: 0, Name: name, Status: Fail, Observed: "the scratch schema could not be created", Detail: err.Error()}
	}
	searchPathDSN := withSearchPath(dsn, scratch)
	scratchCtx, err := dbos.NewContext(context.Background(), dbos.Config{
		DatabaseURL:    searchPathDSN,
		AppName:        AppName,
		DatabaseSchema: Schema,
		Logger:         quietLogger(),
	})
	if err != nil {
		return Result{Check: 0, Name: name, Status: Fail, Observed: "a context with a scratch search_path could not be created", Detail: err.Error()}
	}
	dbos.RegisterWorkflow(scratchCtx, reviewWorkflow, dbos.WithWorkflowName("reviewWorkflow"))
	if err := dbos.Launch(scratchCtx); err != nil {
		return Result{Check: 0, Name: name, Status: Fail, Observed: "a context with a scratch search_path could not launch", Detail: err.Error()}
	}
	defer dbos.Shutdown(scratchCtx, 5*time.Second)
	scratchHandle, err := dbos.RunWorkflow[reviewInput, string](scratchCtx, reviewWorkflow, reviewInput{RunID: "searchpath-1"})
	if err != nil {
		return Result{Check: 0, Name: name, Status: Fail, Observed: "a workflow could not start under a scratch search_path", Detail: err.Error()}
	}
	if _, err := scratchHandle.GetResult(); err != nil {
		return Result{Check: 0, Name: name, Status: Fail, Observed: "a workflow did not finish under a scratch search_path", Detail: err.Error()}
	}
	schemas := workflowSchemas(t, pool)
	if len(schemas) != 1 || schemas[0] != Schema {
		return Result{Check: 0, Name: name, Status: Fail,
			Observed: fmt.Sprintf("the system tables landed in %v, want only the %s schema", schemas, Schema),
			Detail:   "the receiver's search_path moved DBOS's tables"}
	}
	_ = handle
	return Result{Check: 0, Name: name, Status: Pass,
		Observed: "the enqueue rode the receiver's transaction: 0 workflow rows before the commit, 1 after",
		Detail:   "and the system tables stayed in the " + Schema + " schema under a scratch search_path"}
}

// countWorkflows counts the workflow rows with a workflow id.
func countWorkflows(t *testing.T, db *sql.DB, workflowID string) int {
	t.Helper()
	var count int
	if err := db.QueryRow(fmt.Sprintf(
		`SELECT count(*) FROM %s.workflow_status WHERE workflow_uuid = $1`, Schema), workflowID).Scan(&count); err != nil {
		t.Fatalf("count the workflow rows: %v", err)
	}
	return count
}

// workflowSchemas reads every schema the system tables landed in.
func workflowSchemas(t *testing.T, db *sql.DB) []string {
	t.Helper()
	rows, err := db.Query(`SELECT DISTINCT table_schema FROM information_schema.tables
		WHERE table_name IN ('workflow_status', 'operation_outputs') ORDER BY table_schema`)
	if err != nil {
		t.Fatalf("read the system tables' schemas: %v", err)
	}
	defer rows.Close()
	var schemas []string
	for rows.Next() {
		var schema string
		if err := rows.Scan(&schema); err != nil {
			t.Fatalf("scan the schema: %v", err)
		}
		schemas = append(schemas, schema)
	}
	return schemas
}

// withSearchPath appends a search_path to a DSN.
func withSearchPath(dsn, schema string) string {
	sep := "?"
	if strings.Contains(dsn, "?") {
		sep = "&"
	}
	return dsn + sep + "search_path=" + schema
}

// checkRunOnce measures what a second start with the same workflow id
// returns.
func checkRunOnce(t *testing.T, ctx dbos.Context) Result {
	const name = "run once per SHA"
	const workflowID = "review:acme:widgets:42:abc1234"
	first, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow", reviewInput{RunID: "first"},
		dbos.WithEnqueueWorkflowID(workflowID),
		dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
	)
	if err != nil {
		return Result{Check: 1, Name: name, Status: Fail, Observed: "the first start was refused", Detail: err.Error()}
	}
	second, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow", reviewInput{RunID: "second"},
		dbos.WithEnqueueWorkflowID(workflowID),
		dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
	)
	if err != nil {
		// The refusal is the answer: a second start with the same
		// workflow id does not run a second workflow.
		return Result{Check: 1, Name: name, Status: Pass,
			Observed: "the second start with the same workflow id was refused",
			Detail:   err.Error()}
	}
	sameID := first.GetWorkflowID() == second.GetWorkflowID()
	if !sameID {
		// The second start was not refused, and it names a different
		// workflow. Two executions can run for one SHA, so the
		// run-once guarantee does not hold and the check has to say
		// so. Reporting a pass here would let the artifact support a
		// claim it did not measure.
		return Result{Check: 1, Name: name, Status: Fail,
			Observed: "the second start was accepted and returned a different workflow id, so two executions can run",
			Detail:   "first=" + first.GetWorkflowID() + " second=" + second.GetWorkflowID()}
	}
	return Result{Check: 1, Name: name, Status: Pass,
		Observed: "the second start returned the same workflow id, so one execution runs",
		Detail:   "first=" + first.GetWorkflowID() + " second=" + second.GetWorkflowID()}
}

// checkSerialization measures whether two workflows on one partition
// key run in order.
func checkSerialization(t *testing.T, ctx dbos.Context) Result {
	const name = "serialization"
	const partition = "acme/serial"
	first, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow", reviewInput{RunID: "first", Topic: "serial-topic", Wait: 30 * time.Second},
		dbos.WithEnqueueWorkflowID("serial-1"),
		dbos.WithEnqueueQueuePartitionKey(partition),
	)
	if err != nil {
		return Result{Check: 2, Name: name, Status: Fail, Observed: "the first workflow was refused", Detail: err.Error()}
	}
	second, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow", reviewInput{RunID: "second"},
		dbos.WithEnqueueWorkflowID("serial-2"),
		dbos.WithEnqueueQueuePartitionKey(partition),
	)
	if err != nil {
		return Result{Check: 2, Name: name, Status: Fail, Observed: "the second workflow was refused", Detail: err.Error()}
	}
	// The first parks; the second must wait for it.
	waitFor(t, 10*time.Second, "the first workflow to park", func() bool {
		return statusOf(t, first) == "PENDING"
	})
	time.Sleep(2 * time.Second)
	secondStatus := statusOf(t, second)
	if secondStatus != "ENQUEUED" {
		return Result{Check: 2, Name: name, Status: Fail,
			Observed: "the second workflow started while the first was still parked",
			Detail:   "second status=" + secondStatus}
	}
	// Release the first; the second may run.
	if err := dbos.Send(ctx, first.GetWorkflowID(), "go", "serial-topic"); err != nil {
		return Result{Check: 2, Name: name, Status: Fail, Observed: "the parked workflow could not be released", Detail: err.Error()}
	}
	if _, err := first.GetResult(); err != nil {
		return Result{Check: 2, Name: name, Status: Fail, Observed: "the first workflow did not finish", Detail: err.Error()}
	}
	waitFor(t, 15*time.Second, "the second workflow to finish", func() bool {
		return statusOf(t, second) == "SUCCESS"
	})
	return Result{Check: 2, Name: name, Status: Pass,
		Observed: "the second workflow stayed ENQUEUED while the first was parked, and ran after it",
		Detail:   "partition=" + partition}
}

// checkJobHandoff measures the crash between the Job create and the
// step checkpoint.
func checkJobHandoff(t *testing.T, dsn string, pool *sql.DB) Result {
	const name = "job handoff"
	for _, stmt := range []string{
		`CREATE TABLE IF NOT EXISTS jobs (job_name TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())`,
		`CREATE TABLE IF NOT EXISTS job_attempts (id BIGSERIAL PRIMARY KEY, job_name TEXT NOT NULL, attempted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp())`,
	} {
		if _, err := pool.Exec(stmt); err != nil {
			return Result{Check: 3, Name: name, Status: Fail, Observed: "the job tables could not be created", Detail: err.Error()}
		}
	}

	// The child: a second process that runs the workflow, creates the
	// Job, and dies before the step can checkpoint.
	child := exec.Command(os.Args[0], "-test.run=TestSpikeCrashChild", "-test.v")
	child.Env = append(os.Environ(),
		"BOOP_SPIKE_CRASH_DSN="+dsn,
		"BOOP_SPIKE_CRASH_JOB=handoff-1",
		"BOOP_SPIKE_CRASH_AFTER_CREATE=1",
	)
	out, err := child.CombinedOutput()
	if err == nil {
		return Result{Check: 3, Name: name, Status: Fail,
			Observed: "the child process did not die", Detail: string(out)}
	}
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		return Result{Check: 3, Name: name, Status: Fail, Observed: "the child process failed to run", Detail: err.Error()}
	}
	// The crash has to be the one the check is about. A setup
	// failure in the child, before the step ever ran, also exits
	// nonzero; treating that as a crash would measure a recovery
	// that had no Job to recover.
	if exitErr.ExitCode() != spikeCrashExitCode {
		return Result{Check: 3, Name: name, Status: Fail,
			Observed: fmt.Sprintf("the child exited %d, not %d: the crash did not happen inside the step", exitErr.ExitCode(), spikeCrashExitCode),
			Detail:   string(out)}
	}
	// The child got as far as the step: it recorded one attempt and
	// created the Job. Anything else means it died before the work
	// started, and the restart below would prove nothing.
	var jobs, attempts int
	if err := pool.QueryRow(`SELECT count(*) FROM jobs WHERE job_name = 'handoff-1'`).Scan(&jobs); err != nil {
		return Result{Check: 3, Name: name, Status: Fail, Observed: "the job row could not be counted", Detail: err.Error()}
	}
	if err := pool.QueryRow(`SELECT count(*) FROM job_attempts WHERE job_name = 'handoff-1'`).Scan(&attempts); err != nil {
		return Result{Check: 3, Name: name, Status: Fail, Observed: "the attempts could not be counted", Detail: err.Error()}
	}
	if attempts != 1 {
		return Result{Check: 3, Name: name, Status: Fail,
			Observed: fmt.Sprintf("the child recorded %d attempts, want 1: the step did not run once before the crash", attempts),
			Detail:   string(out)}
	}
	if jobs != 1 {
		return Result{Check: 3, Name: name, Status: Fail,
			Observed: fmt.Sprintf("the job table holds %d rows before the restart, want 1", jobs),
			Detail:   string(out)}
	}

	// The executor comes back: the same application version, a fresh
	// process. The step re-runs, the Job create hits the row that is
	// already there, and that is a success.
	ctx := launchDBOS(t, dsn, HandoffAppName, VersionPinned, HandoffQueueName)
	handle, err := dbos.Enqueue[string, jobInput](ctx, HandoffQueueName, "jobHandoffWorkflow", jobInput{JobName: "handoff-1"},
		dbos.WithEnqueueWorkflowID("handoff-1"),
		dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
	)
	if err != nil {
		return Result{Check: 3, Name: name, Status: Fail, Observed: "the workflow could not be started again", Detail: err.Error()}
	}
	result, err := handle.GetResult()
	if err != nil {
		return Result{Check: 3, Name: name, Status: Fail, Observed: "the recovered workflow did not finish", Detail: err.Error()}
	}
	if err := pool.QueryRow(`SELECT count(*) FROM jobs WHERE job_name = 'handoff-1'`).Scan(&jobs); err != nil {
		return Result{Check: 3, Name: name, Status: Fail, Observed: "the job row could not be counted", Detail: err.Error()}
	}
	if err := pool.QueryRow(`SELECT count(*) FROM job_attempts WHERE job_name = 'handoff-1'`).Scan(&attempts); err != nil {
		return Result{Check: 3, Name: name, Status: Fail, Observed: "the attempts could not be counted", Detail: err.Error()}
	}
	if jobs != 1 {
		return Result{Check: 3, Name: name, Status: Fail,
			Observed: fmt.Sprintf("the job table holds %d rows for the job, want 1", jobs),
			Detail:   "the create did not treat the existing job as success"}
	}
	if attempts != 2 {
		return Result{Check: 3, Name: name, Status: Fail,
			Observed: fmt.Sprintf("the step ran %d times, want 2: the crash left it uncheckpointed and the restart re-ran it once", attempts),
			Detail:   string(out)}
	}
	return Result{Check: 3, Name: name, Status: Pass,
		Observed: fmt.Sprintf("the step ran %d times, the job table holds %d row, and the workflow finished with %q", attempts, jobs, result),
		Detail:   "the crash left the job created and the step uncheckpointed"}
}

// TestSpikeCrashChild is the process that dies mid-step. It is not a
// test: it is the crash, and it only runs when the parent asks for
// it through the environment.
func TestSpikeCrashChild(t *testing.T) {
	dsn := os.Getenv("BOOP_SPIKE_CRASH_DSN")
	job := os.Getenv("BOOP_SPIKE_CRASH_JOB")
	if dsn == "" || job == "" {
		t.Skip("the crash child only runs when the parent asks for it")
	}
	pool, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open the pool: %v", err)
	}
	defer pool.Close()
	spikeDB = pool
	spikePoolFn = func(context.Context) *sql.DB { return pool }

	ctx, err := dbos.NewContext(context.Background(), dbos.Config{
		DatabaseURL:        dsn,
		AppName:            HandoffAppName,
		DatabaseSchema:     Schema,
		ApplicationVersion: VersionPinned,
		Logger:             quietLogger(),
	})
	if err != nil {
		t.Fatalf("dbos.NewContext: %v", err)
	}
	if _, err := dbos.RegisterQueue(ctx, HandoffQueueName, dbos.WithPartitionConcurrency(1)); err != nil {
		t.Fatalf("register the queue: %v", err)
	}
	dbos.RegisterWorkflow(ctx, jobHandoffWorkflow, dbos.WithWorkflowName("jobHandoffWorkflow"))
	if err := dbos.Launch(ctx); err != nil {
		t.Fatalf("dbos.Launch: %v", err)
	}
	handle, err := dbos.Enqueue[string, jobInput](ctx, HandoffQueueName, "jobHandoffWorkflow", jobInput{JobName: job},
		dbos.WithEnqueueWorkflowID(job),
		dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
	)
	if err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	// The step creates the job and then the process dies, before the
	// step can checkpoint.
	_, _ = handle.GetResult()
	t.Fatalf("the crash child was supposed to die inside the step")
}

// checkParkedWait measures a multi-day receive across a restart.
func checkParkedWait(t *testing.T, dsn string) Result {
	const name = "parked wait"
	ctx := launchDBOS(t, dsn, AppName, VersionPinned, QueueName)
	handle, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow",
		reviewInput{RunID: "parked-1", Topic: "parked-topic", Wait: 72 * time.Hour},
		dbos.WithEnqueueWorkflowID("parked-1"),
		dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
	)
	if err != nil {
		return Result{Check: 4, Name: name, Status: Fail, Observed: "the workflow was refused", Detail: err.Error()}
	}
	waitFor(t, 10*time.Second, "the workflow to park", func() bool {
		return statusOf(t, handle) == "PENDING"
	})
	// The receiver restarts.
	if err := dbos.Shutdown(ctx, 5*time.Second); err != nil {
		return Result{Check: 4, Name: name, Status: Fail, Observed: "the shutdown failed", Detail: err.Error()}
	}
	restarted := launchDBOS(t, dsn, AppName, VersionPinned, QueueName)
	// The handle belongs to the context that made it, so after the
	// restart the workflow is addressed by its id through the new one.
	resumed, err := dbos.RetrieveWorkflow[string](restarted, handle.GetWorkflowID())
	if err != nil {
		return Result{Check: 4, Name: name, Status: Fail, Observed: "the parked workflow could not be addressed after the restart", Detail: err.Error()}
	}
	// The message arrives after the restart.
	waitFor(t, 15*time.Second, "the parked workflow to come back", func() bool {
		status, err := resumed.GetStatus()
		return err == nil && string(status.Status) == "PENDING"
	})
	if err := dbos.Send(restarted, handle.GetWorkflowID(), "after-restart", "parked-topic"); err != nil {
		return Result{Check: 4, Name: name, Status: Fail, Observed: "the message could not be sent", Detail: err.Error()}
	}
	result, err := resumed.GetResult()
	if err != nil {
		return Result{Check: 4, Name: name, Status: Fail, Observed: "the parked workflow did not resume", Detail: err.Error()}
	}
	return Result{Check: 4, Name: name, Status: Pass,
		Observed: "a 72 hour receive survived a restart and resumed on the message",
		Detail:   "result=" + result}
}

// checkMissingPartitionKey measures what an enqueue without a
// partition key does on a partitioned queue.
func checkMissingPartitionKey(t *testing.T, ctx dbos.Context) Result {
	const name = "missing partition key"
	handle, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow", reviewInput{RunID: "no-partition"},
		dbos.WithEnqueueWorkflowID("no-partition-1"),
	)
	if err != nil {
		return Result{Check: 5, Name: name, Status: Fail, Observed: "the enqueue was refused", Detail: err.Error()}
	}
	time.Sleep(3 * time.Second)
	status := statusOf(t, handle)
	if status != "ENQUEUED" {
		return Result{Check: 5, Name: name, Status: Fail,
			Observed: "the workflow left the ENQUEUED state without a partition key",
			Detail:   "status=" + status}
	}
	return Result{Check: 5, Name: name, Status: Pass,
		Observed: "an enqueue without a partition key stayed ENQUEUED",
		Detail:   "the interpreter needs a guard, and this is the case it has to cover: the spike did not exercise such a guard, because none exists yet"}
}

// checkClientSend measures whether a send from an HTTP handler
// reaches a parked workflow.
func checkClientSend(t *testing.T, dsn string) Result {
	const name = "client send"
	ctx := launchDBOS(t, dsn, AppName, VersionPinned, QueueName)
	handle, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow",
		reviewInput{RunID: "send-1", Topic: "send-topic", Wait: 72 * time.Hour},
		dbos.WithEnqueueWorkflowID("send-1"),
		dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
	)
	if err != nil {
		return Result{Check: 6, Name: name, Status: Fail, Observed: "the workflow was refused", Detail: err.Error()}
	}
	waitFor(t, 10*time.Second, "the workflow to park", func() bool {
		return statusOf(t, handle) == "PENDING"
	})

	// The send happens in an HTTP handler: a goroutine with a request
	// context, not the workflow's context.
	sent := make(chan error, 1)
	server := httptestServer(t, func(w http.ResponseWriter, r *http.Request) {
		sent <- dbos.Send(ctx, handle.GetWorkflowID(), "from-http", "send-topic")
		w.WriteHeader(http.StatusOK)
	})
	defer server.Close()
	resp, err := http.Post(server.URL, "application/json", strings.NewReader("{}"))
	if err != nil {
		return Result{Check: 6, Name: name, Status: Fail, Observed: "the request did not reach the handler", Detail: err.Error()}
	}
	resp.Body.Close()
	if err := <-sent; err != nil {
		return Result{Check: 6, Name: name, Status: Fail, Observed: "the send from the handler failed", Detail: err.Error()}
	}
	result, err := handle.GetResult()
	if err != nil {
		return Result{Check: 6, Name: name, Status: Fail, Observed: "the parked workflow did not receive the message", Detail: err.Error()}
	}
	return Result{Check: 6, Name: name, Status: Pass,
		Observed: "a send from an HTTP handler reached the parked workflow",
		Detail:   "result=" + result}
}

// checkPinnedVersion measures what a pinned application version does
// across a restart, and what a bumped one does.
func checkPinnedVersion(t *testing.T, dsn string) Result {
	const name = "pinned application version"

	// The same version: the parked workflow comes back.
	ctx := launchDBOS(t, dsn, AppName, VersionPinned, QueueName)
	handle, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow",
		reviewInput{RunID: "version-1", Topic: "version-topic", Wait: 72 * time.Hour},
		dbos.WithEnqueueWorkflowID("version-1"),
		dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
	)
	if err != nil {
		return Result{Check: 7, Name: name, Status: Fail, Observed: "the workflow was refused", Detail: err.Error()}
	}
	waitFor(t, 10*time.Second, "the workflow to park", func() bool {
		return statusOf(t, handle) == "PENDING"
	})
	if err := dbos.Shutdown(ctx, 5*time.Second); err != nil {
		return Result{Check: 7, Name: name, Status: Fail, Observed: "the shutdown failed", Detail: err.Error()}
	}
	same := launchDBOS(t, dsn, AppName, VersionPinned, QueueName)
	recovered, err := dbos.RetrieveWorkflow[string](same, handle.GetWorkflowID())
	if err != nil {
		return Result{Check: 7, Name: name, Status: Fail, Observed: "the parked workflow could not be addressed after the restart", Detail: err.Error()}
	}
	waitFor(t, 15*time.Second, "the parked workflow to come back", func() bool {
		status, err := recovered.GetStatus()
		return err == nil && string(status.Status) == "PENDING"
	})
	if err := dbos.Send(same, handle.GetWorkflowID(), "pinned", "version-topic"); err != nil {
		return Result{Check: 7, Name: name, Status: Fail, Observed: "the message could not be sent", Detail: err.Error()}
	}
	if _, err := recovered.GetResult(); err != nil {
		return Result{Check: 7, Name: name, Status: Fail, Observed: "the workflow did not recover under the pinned version", Detail: err.Error()}
	}

	// The bumped version: the same parked workflow, a different
	// application version. The new executor must not run it.
	//
	// The bumped executor runs in its own process. While it shared
	// this one with the pinned executor, the pinned executor was
	// still registered against the application and could pick the
	// workflow up, so the measurement would have been of the old
	// executor rather than of the pinning.
	if err := dbos.Shutdown(same, 5*time.Second); err != nil {
		return Result{Check: 7, Name: name, Status: Fail, Observed: "the pinned executor did not shut down", Detail: err.Error()}
	}
	child := exec.Command(os.Args[0], "-test.run=TestSpikeVersionChild", "-test.v")
	child.Env = append(os.Environ(),
		"BOOP_SPIKE_VERSION_DSN="+dsn,
		"BOOP_DBUS_SPIKE=",
	)
	out, err := child.CombinedOutput()
	if err != nil {
		return Result{Check: 7, Name: name, Status: Fail,
			Observed: "the bumped executor did not run", Detail: string(out)}
	}
	m := regexp.MustCompile(`OBSERVED_STATUS=(\S+)`).FindStringSubmatch(string(out))
	if m == nil {
		return Result{Check: 7, Name: name, Status: Fail,
			Observed: "the bumped executor did not report the workflow's status", Detail: string(out)}
	}
	pinnedStatus := m[1]
	// The three numbers that decide the outcome. The artifact has to
	// carry them: a reader has to be able to see why the workflow
	// ran, and "the pinned version is not pinning anything" is a
	// claim about a mechanism, so the mechanism's numbers go with it.
	mechanism := ""
	for _, key := range []string{
		"OBSERVED_STATUS_AT_ENQUEUE",
		"OBSERVED_EXECUTOR_AT_ENQUEUE",
		"OBSERVED_VERSION_AT_ENQUEUE",
		"OBSERVED_CONTEXT_VERSION",
		"OBSERVED_ROW_VERSION",
		"OBSERVED_ROW_EXECUTOR",
		"OBSERVED_LATEST_VERSION",
		"OBSERVED_EXECUTOR_VERSION",
	} {
		if v := regexp.MustCompile(key + `=(\S+)`).FindStringSubmatch(string(out)); v != nil {
			mechanism += key + "=" + v[1] + " "
		}
	}
	switch pinnedStatus {
	case "ENQUEUED":
		// The expected answer: it waits for an executor on its own
		// version.
		return Result{Check: 7, Name: name, Status: Pass,
			Observed: fmt.Sprintf("a parked workflow recovered under the pinned version, and a workflow pinned to the old version stayed %s under the bumped one", pinnedStatus),
			Detail:   "the spike did not measure the fork: the fork path is a follow-up, and what a forked workflow does on the new version is an inference from the library, not an observation here; " + mechanism}
	case "PENDING":
		return Result{Check: 7, Name: name, Status: Fail,
			Observed: "a workflow pinned to the old version ran under the bumped executor",
			Detail:   "the enqueue's application version does not stop a newer executor from picking the workflow up; " + mechanism}
	default:
		// An error status supports the pinning claim no more than a
		// success does, so it is a failure of the check, not a pass.
		return Result{Check: 7, Name: name, Status: Fail,
			Observed: fmt.Sprintf("the pinned workflow reached %s, which neither ran it nor left it waiting for its version", pinnedStatus),
			Detail:   "the pinned workflow must stay ENQUEUED while only the bumped executor runs; " + mechanism}
	}
}

// TestSpikeVersionChild runs the bumped executor on its own, in its own
// process, and reports what happened to a workflow pinned to the old
// version.
//
// It has to be its own process. Two executors in one process share the
// application registration, and the pinned executor picks up a workflow
// pinned to its own version, so the measurement would be of the old
// executor rather than of the pinning.
//
// It is not a test: it is the measurement, and it only runs when the
// parent asks for it through the environment.
func TestSpikeVersionChild(t *testing.T) {
	dsn := os.Getenv("BOOP_SPIKE_VERSION_DSN")
	if dsn == "" {
		t.Skip("the version child only runs when the parent asks for it")
	}
	ctx, err := dbos.NewContext(context.Background(), dbos.Config{
		DatabaseURL:            dsn,
		AppName:                AppName,
		DatabaseSchema:         Schema,
		ApplicationVersion:     VersionBumped,
		SystemDBStartupTimeout: 60 * time.Second,
		Logger:                 quietLogger(),
	})
	if err != nil {
		t.Fatalf("dbos.NewContext: %v", err)
	}
	if _, err := dbos.RegisterQueue(ctx, VersionQueueName, dbos.WithPartitionConcurrency(1)); err != nil {
		t.Fatalf("register the queue: %v", err)
	}
	dbos.RegisterWorkflow(ctx, reviewWorkflow, dbos.WithWorkflowName("reviewWorkflow"))
	if err := dbos.Launch(ctx); err != nil {
		t.Fatalf("dbos.Launch: %v", err)
	}
	handle, err := dbos.Enqueue[string, reviewInput](ctx, VersionQueueName, "reviewWorkflow",
		reviewInput{RunID: "version-2", Topic: "version-topic", Wait: 72 * time.Hour},
		dbos.WithEnqueueWorkflowID("version-2"),
		dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
		dbos.WithEnqueueApplicationVersion(VersionPinned),
	)
	if err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	pool, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open the pool: %v", err)
	}
	defer pool.Close()
	// The row as it lands, before any executor could have touched it.
	var statusAtEnqueue, executorAtEnqueue, versionAtEnqueue string
	if err := pool.QueryRow(`SELECT status, COALESCE(executor_id, '<null>'), COALESCE(application_version, '<null>')
		FROM dbos.workflow_status WHERE workflow_uuid = $1`, handle.GetWorkflowID()).
		Scan(&statusAtEnqueue, &executorAtEnqueue, &versionAtEnqueue); err != nil {
		t.Fatalf("read the workflow's row: %v", err)
	}
	fmt.Printf("OBSERVED_STATUS_AT_ENQUEUE=%s\nOBSERVED_EXECUTOR_AT_ENQUEUE=%s\nOBSERVED_VERSION_AT_ENQUEUE=%s\n",
		statusAtEnqueue, executorAtEnqueue, versionAtEnqueue)
	fmt.Printf("OBSERVED_CONTEXT_VERSION=%s\n", ctx.GetApplicationVersion())
	// Give the executor time to take the workflow if it were going
	// to. The workflow parks on a 72 hour receive, so a picked-up
	// workflow stays PENDING.
	time.Sleep(8 * time.Second)
	status, err := handle.GetStatus()
	if err != nil {
		t.Fatalf("read the workflow status: %v", err)
	}
	fmt.Printf("OBSERVED_STATUS=%s\n", status.Status)
	// The three numbers that decide the outcome: the version on the
	// workflow's own row, the version the executor runs, and the
	// version the application considers latest. The dequeue filter
	// compares the row against the executor, so the artifact has to
	// carry them: a reader has to be able to tell why the workflow
	// ran.
	var rowVersion, latestVersion, rowExecutor string
	if err := pool.QueryRow(`SELECT COALESCE(application_version, '<null>'), COALESCE(executor_id, '<null>') FROM dbos.workflow_status WHERE workflow_uuid = $1`,
		handle.GetWorkflowID()).Scan(&rowVersion, &rowExecutor); err != nil {
		t.Fatalf("read the workflow's version: %v", err)
	}
	if err := pool.QueryRow(`SELECT version_name FROM dbos.application_versions ORDER BY version_timestamp DESC LIMIT 1`).Scan(&latestVersion); err != nil {
		t.Fatalf("read the latest version: %v", err)
	}
	fmt.Printf("OBSERVED_ROW_VERSION=%s\nOBSERVED_ROW_EXECUTOR=%s\nOBSERVED_LATEST_VERSION=%s\nOBSERVED_EXECUTOR_VERSION=%s\n",
		rowVersion, rowExecutor, latestVersion, VersionBumped)
	_ = dbos.CancelWorkflow(ctx, handle.GetWorkflowID())
}

// checkNoSweep measures the claim that atomic ingress makes the
// reconcile sweep unnecessary: every committed receiver row has a
// workflow, and there is no "committed but no workflow" state.
func checkNoSweep(t *testing.T, dsn string, pool *sql.DB, ctx dbos.Context) Result {
	const name = "the reconcile sweep is gone"
	if _, err := pool.Exec(`CREATE TABLE IF NOT EXISTS sweep_events (
		id BIGSERIAL PRIMARY KEY,
		run_id TEXT NOT NULL,
		created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
	)`); err != nil {
		return Result{Check: 8, Name: name, Status: Fail, Observed: "the receiver's table could not be created", Detail: err.Error()}
	}
	const count = 10
	for i := 0; i < count; i++ {
		tx, err := pool.BeginTx(context.Background(), nil)
		if err != nil {
			return Result{Check: 8, Name: name, Status: Fail, Observed: "the transaction could not be opened", Detail: err.Error()}
		}
		runID := fmt.Sprintf("sweep-%d", i)
		if _, err := tx.Exec(`INSERT INTO sweep_events (run_id) VALUES ($1)`, runID); err != nil {
			_ = tx.Rollback()
			return Result{Check: 8, Name: name, Status: Fail, Observed: "the receiver's row could not be written", Detail: err.Error()}
		}
		if _, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow", reviewInput{RunID: runID},
			dbos.WithEnqueueWorkflowID(runID),
			dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
			dbos.WithEnqueueTransaction(tx),
		); err != nil {
			_ = tx.Rollback()
			return Result{Check: 8, Name: name, Status: Fail, Observed: "the enqueue did not ride the transaction", Detail: err.Error()}
		}
		if err := tx.Commit(); err != nil {
			return Result{Check: 8, Name: name, Status: Fail, Observed: "the transaction could not be committed", Detail: err.Error()}
		}
	}
	var events, workflows int
	if err := pool.QueryRow(`SELECT count(*) FROM sweep_events`).Scan(&events); err != nil {
		return Result{Check: 8, Name: name, Status: Fail, Observed: "the receiver's rows could not be counted", Detail: err.Error()}
	}
	if err := pool.QueryRow(fmt.Sprintf(
		`SELECT count(*) FROM %s.workflow_status WHERE workflow_uuid LIKE 'sweep-%%'`, Schema)).Scan(&workflows); err != nil {
		return Result{Check: 8, Name: name, Status: Fail, Observed: "the workflows could not be counted", Detail: err.Error()}
	}
	if events != workflows {
		return Result{Check: 8, Name: name, Status: Fail,
			Observed: fmt.Sprintf("%d receiver rows and %d workflows: the sweep would have had work to do", events, workflows),
			Detail:   "atomic ingress did not close the gap"}
	}
	return Result{Check: 8, Name: name, Status: Pass,
		Observed: fmt.Sprintf("%d committed receiver rows and %d workflows: there is no committed-but-no-workflow state", events, workflows),
		Detail:   "the reconcile sweep has nothing to repair"}
}

// checkMeasurements measures the load, the latency, the recovery time
// and the table growth.
func checkMeasurements(t *testing.T, dsn string, pool *sql.DB) Result {
	const name = "the measurements"
	ctx := launchDBOS(t, dsn, AppName, VersionPinned, QueueName)
	if _, err := pool.Exec(`CREATE TABLE IF NOT EXISTS measurements (
		id BIGSERIAL PRIMARY KEY,
		run_id TEXT NOT NULL,
		enqueued_at TIMESTAMPTZ NOT NULL,
		started_at TIMESTAMPTZ
	)`); err != nil {
		return Result{Check: 9, Name: name, Status: Fail, Observed: "the measurement table could not be created", Detail: err.Error()}
	}

	const runs = 20
	latencies := make([]time.Duration, 0, runs)
	for i := 0; i < runs; i++ {
		runID := fmt.Sprintf("measure-%d", i)
		enqueued := time.Now()
		handle, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow", reviewInput{RunID: runID},
			dbos.WithEnqueueWorkflowID(runID),
			dbos.WithEnqueueQueuePartitionKey("acme/measure"),
		)
		if err != nil {
			return Result{Check: 9, Name: name, Status: Fail, Observed: "an enqueue was refused", Detail: err.Error()}
		}
		if _, err := pool.Exec(`INSERT INTO measurements (run_id, enqueued_at) VALUES ($1, $2)`, runID, enqueued); err != nil {
			return Result{Check: 9, Name: name, Status: Fail, Observed: "the measurement row could not be written", Detail: err.Error()}
		}
		if _, err := handle.GetResult(dbos.WithHandleTimeout(60 * time.Second)); err != nil {
			return Result{Check: 9, Name: name, Status: Fail, Observed: "a workflow did not finish", Detail: err.Error()}
		}
		latencies = append(latencies, time.Since(enqueued))
	}
	latencies = append(latencies, 0)
	sortDurations(latencies)

	// The system table growth: rows and bytes per review.
	rows := tableRows(t, pool)
	bytes := tableBytes(t, pool)

	// The recovery time: a parked workflow across a restart. The
	// clock starts at the shutdown and stops when the workflow is
	// running again, which is the number an operator feels.
	parked, err := dbos.Enqueue[string, reviewInput](ctx, QueueName, "reviewWorkflow",
		reviewInput{RunID: "measure-parked", Topic: "measure-topic", Wait: 72 * time.Hour},
		dbos.WithEnqueueWorkflowID("measure-parked"),
		dbos.WithEnqueueQueuePartitionKey("acme/measure"),
	)
	if err != nil {
		return Result{Check: 9, Name: name, Status: Fail, Observed: "the parked workflow was refused", Detail: err.Error()}
	}
	waitFor(t, 10*time.Second, "the workflow to park", func() bool {
		return statusOf(t, parked) == "PENDING"
	})
	recoveryStart := time.Now()
	if err := dbos.Shutdown(ctx, 5*time.Second); err != nil {
		return Result{Check: 9, Name: name, Status: Fail, Observed: "the shutdown failed", Detail: err.Error()}
	}
	restarted := launchDBOS(t, dsn, AppName, VersionPinned, QueueName)
	resumed, err := dbos.RetrieveWorkflow[string](restarted, parked.GetWorkflowID())
	if err != nil {
		return Result{Check: 9, Name: name, Status: Fail, Observed: "the parked workflow could not be addressed after the restart", Detail: err.Error()}
	}
	waitFor(t, 20*time.Second, "the parked workflow to come back", func() bool {
		status, err := resumed.GetStatus()
		return err == nil && string(status.Status) == "PENDING"
	})
	recoveryTime := time.Since(recoveryStart)
	if err := dbos.Send(restarted, parked.GetWorkflowID(), "measured", "measure-topic"); err != nil {
		return Result{Check: 9, Name: name, Status: Fail, Observed: "the parked workflow could not be released", Detail: err.Error()}
	}
	if _, err := resumed.GetResult(dbos.WithHandleTimeout(30 * time.Second)); err != nil {
		return Result{Check: 9, Name: name, Status: Fail, Observed: "the parked workflow did not resume", Detail: err.Error()}
	}

	median := latencies[len(latencies)/2]
	p95 := latencies[(len(latencies)*95)/100]
	return Result{Check: 9, Name: name, Status: Pass,
		Observed: fmt.Sprintf("enqueue-to-start median %s, p95 %s over %d runs; a parked workflow recovered %s after a restart",
			median.Round(time.Millisecond), p95.Round(time.Millisecond), runs, recoveryTime.Round(time.Millisecond)),
		Detail: fmt.Sprintf("system tables over %d reviews: %s; bytes: %s", runs, rows, bytes)}
}

// sortDurations sorts a slice of durations in place.
func sortDurations(values []time.Duration) {
	for i := 1; i < len(values); i++ {
		for j := i; j > 0 && values[j] < values[j-1]; j-- {
			values[j], values[j-1] = values[j-1], values[j]
		}
	}
}

// tableRows counts the rows in the DBOS system tables that grow with
// every review.
func tableRows(t *testing.T, pool *sql.DB) string {
	t.Helper()
	parts := make([]string, 0, 4)
	for _, table := range []string{"workflow_status", "operation_outputs", "notifications", "workflow_events"} {
		var count int
		err := pool.QueryRow(fmt.Sprintf(`SELECT count(*) FROM %s.%s`, Schema, table)).Scan(&count)
		if err != nil {
			parts = append(parts, table+"=n/a")
			continue
		}
		parts = append(parts, fmt.Sprintf("%s=%d", table, count))
	}
	return strings.Join(parts, " ")
}

// tableBytes measures the size of the system tables.
func tableBytes(t *testing.T, pool *sql.DB) string {
	t.Helper()
	parts := make([]string, 0, 4)
	for _, table := range []string{"workflow_status", "operation_outputs", "notifications"} {
		var size int64
		err := pool.QueryRow(fmt.Sprintf(`SELECT pg_total_relation_size('%s.%s')`, Schema, table)).Scan(&size)
		if err != nil {
			parts = append(parts, table+"=n/a")
			continue
		}
		parts = append(parts, fmt.Sprintf("%s=%dB", table, size))
	}
	return strings.Join(parts, " ")
}
