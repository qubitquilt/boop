package workflow

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"
	_ "github.com/jackc/pgx/v5/stdlib"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/pgtest"
)

// The queue and the workflow the tests park on. The names are the
// receiver's own: the review queue is partitioned by tenant/repo,
// and the review workflow is the one the phase registers.
const (
	testQueue    = "review"
	testWorkflow = "reviewWorkflow"
)

// parkedInput is the parked workflow's input: the topic it waits on
// and how long it is willing to wait.
type parkedInput struct {
	Topic string        `json:"topic"`
	Wait  time.Duration `json:"wait"`
}

// parkedWorkflow parks on a receive until a message arrives. It is
// the shape the review workflow has: the review runs, then the
// receiver waits for the runner's terminal POST, which can be half
// an hour away.
func parkedWorkflow(ctx dbos.Context, in parkedInput) (string, error) {
	return dbos.Recv[string](ctx, in.Topic, in.Wait)
}

// quietLogger keeps the DBOS chatter out of the test log. The
// assertions are the test's own, not the SDK's.
func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelError}))
}

// scratchDatabase returns a DSN for an empty database of its own.
func scratchDatabase(t *testing.T) string {
	t.Helper()
	return pgtest.Fresh(t, func(ctx context.Context, dsn string) error { return nil })
}

// receiverDatabase returns a migrated database and the store bound
// to it: the receiver's own database, in the shape the check sees
// it.
func receiverDatabase(t *testing.T) (string, *store.Store) {
	t.Helper()
	dsn := pgtest.Fresh(t, func(ctx context.Context, dsn string) error {
		s, err := store.Open(ctx, dsn)
		if err != nil {
			return err
		}
		return s.Close()
	})
	s, err := store.Open(context.Background(), dsn)
	if err != nil {
		t.Fatalf("open the receiver's store: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return dsn, s
}

// TestBOOP523_TheWiringDefaultsToThePhaseValues pins the defaults.
//
// The application name and the pinned version are the two values an
// operator reads out of the system tables, and the pinned version is
// the one that must not drift per release.
func TestBOOP523_TheWiringDefaultsToThePhaseValues(t *testing.T) {
	cfg := FromEnv("postgres://example/boop", "", "")
	if cfg.ApplicationName != DefaultApplicationName {
		t.Errorf("application name = %q, want %q", cfg.ApplicationName, DefaultApplicationName)
	}
	if cfg.ApplicationVersion != DefaultApplicationVersion {
		t.Errorf("application version = %q, want %q", cfg.ApplicationVersion, DefaultApplicationVersion)
	}
	if cfg.Schema != Schema {
		t.Errorf("schema = %q, want %q", cfg.Schema, Schema)
	}
	if cfg.SystemDatabaseURL != "postgres://example/boop" {
		t.Errorf("system database URL = %q, want the value it was given", cfg.SystemDatabaseURL)
	}

	// An explicit value wins, and a whitespace-only value is not a
	// value: it falls back to the default rather than becoming an
	// application named " ".
	cfg = FromEnv("postgres://example/boop", "boop-other", "phase-two")
	if cfg.ApplicationName != "boop-other" {
		t.Errorf("application name = %q, want %q", cfg.ApplicationName, "boop-other")
	}
	if cfg.ApplicationVersion != "phase-two" {
		t.Errorf("application version = %q, want %q", cfg.ApplicationVersion, "phase-two")
	}
	cfg = FromEnv("postgres://example/boop", "   ", "  ")
	if cfg.ApplicationName != DefaultApplicationName {
		t.Errorf("application name = %q, want the default", cfg.ApplicationName)
	}
	if cfg.ApplicationVersion != DefaultApplicationVersion {
		t.Errorf("application version = %q, want the default", cfg.ApplicationVersion)
	}
}

// TestBOOP523_AnAbsentSystemDatabaseURLIsRefused pins the boot
// failure.
//
// The receiver reads its environment once at boot, so a missing
// system database URL has to fail there, with the variable named. A
// runtime error on the first delivery an hour later is the same
// misconfiguration seen too late.
func TestBOOP523_AnAbsentSystemDatabaseURLIsRefused(t *testing.T) {
	orchestrator, err := New(context.Background(), FromEnv("", "", ""), quietLogger())
	if err == nil {
		t.Fatal("the orchestrator started without a system database URL")
	}
	if orchestrator != nil {
		t.Error("the orchestrator was returned alongside the error")
	}
	if !strings.Contains(err.Error(), EnvSystemDatabaseURL) {
		t.Errorf("the error does not name %s: %v", EnvSystemDatabaseURL, err)
	}
}

// TestBOOP523_TheSystemTablesMustBeInTheReceiversDatabase pins the
// "no second database, no second DSN" rule.
//
// The receiver enqueues inside its own transaction, so the run row
// and the workflow are one commit. That only holds when the system
// tables are in the receiver's own database.
func TestBOOP523_TheSystemTablesMustBeInTheReceiversDatabase(t *testing.T) {
	ctx := context.Background()

	// The receiver's own database: migrated, with the store's
	// tables in it.
	receiverDSN, receiverStore := receiverDatabase(t)

	// A second database, which is the mistake the rule exists for.
	otherDSN := scratchDatabase(t)

	// The orchestrator points at the second database. Its system
	// tables land there, and the receiver's database cannot see
	// them, so the check fails and says why.
	other, err := New(ctx, FromEnv(otherDSN, "boop-receiver-test", DefaultApplicationVersion), quietLogger())
	if err != nil {
		t.Fatalf("create the orchestrator: %v", err)
	}
	defer func() { _ = other.Shutdown(ctx, 5*time.Second) }()

	err = VerifySystemDatabase(ctx, receiverStore.DB(), other.Schema())
	if err == nil {
		t.Fatal("the check accepted a system database that is not the receiver's")
	}
	if !strings.Contains(err.Error(), "not in the receiver's own database") {
		t.Errorf("the error does not explain the problem: %v", err)
	}

	// The same orchestrator, pointed at the receiver's own
	// database. The check passes.
	same, err := New(ctx, FromEnv(receiverDSN, "boop-receiver-test", DefaultApplicationVersion), quietLogger())
	if err != nil {
		t.Fatalf("create the orchestrator against the receiver's database: %v", err)
	}
	defer func() { _ = same.Shutdown(ctx, 5*time.Second) }()

	if err := VerifySystemDatabase(ctx, receiverStore.DB(), same.Schema()); err != nil {
		t.Errorf("the check refused the receiver's own database: %v", err)
	}
}

// TestBOOP523_ADrainedReceiverLeavesParkedWorkflowsResumable pins
// the drain.
//
// The review workflow parks while the runner works, which can be
// half an hour. When the receiver stops, the workflow has to come
// back on the next boot, under the same application version. A
// drained receiver that lost its parked workflows would lose a
// review every time the pod moved.
func TestBOOP523_ADrainedReceiverLeavesParkedWorkflowsResumable(t *testing.T) {
	ctx := context.Background()
	dsn := scratchDatabase(t)

	const workflowID = "review-parked-1"
	const topic = "review-terminal"

	first := startOrchestrator(t, ctx, dsn)
	_, err := dbos.Enqueue[string, parkedInput](first.DBOS(), testQueue, testWorkflow,
		parkedInput{Topic: topic, Wait: 72 * time.Hour},
		dbos.WithEnqueueWorkflowID(workflowID),
		dbos.WithEnqueueQueuePartitionKey("acme/widgets"),
	)
	if err != nil {
		t.Fatalf("enqueue the workflow: %v", err)
	}
	waitForStatus(t, first, workflowID, "PENDING", 30*time.Second)

	// The receiver stops: the drain, inside the shutdown window.
	drainCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := first.Shutdown(drainCtx, 10*time.Second); err != nil {
		t.Fatalf("drain the orchestrator: %v", err)
	}

	// The receiver comes back, under the same application version.
	second := startOrchestrator(t, ctx, dsn)
	defer func() { _ = second.Shutdown(ctx, 10*time.Second) }()

	resumed, err := dbos.RetrieveWorkflow[string](second.DBOS(), workflowID)
	if err != nil {
		t.Fatalf("address the parked workflow after the restart: %v", err)
	}
	waitForStatus(t, second, workflowID, "PENDING", 30*time.Second)

	// The runner's terminal POST arrives.
	if err := dbos.Send(second.DBOS(), workflowID, "terminal", topic); err != nil {
		t.Fatalf("send the terminal status: %v", err)
	}
	result, err := resumed.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("the parked workflow did not resume: %v", err)
	}
	if result != "terminal" {
		t.Errorf("the resumed workflow returned %q, want %q", result, "terminal")
	}
}

// startOrchestrator launches an orchestrator against a database, with
// the review queue and the parked workflow registered.
func startOrchestrator(t *testing.T, ctx context.Context, dsn string) *Orchestrator {
	t.Helper()
	orchestrator, err := New(ctx, FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		WithQueue(testQueue, dbos.WithPartitionConcurrency(1)),
		WithWorkflow(parkedWorkflow, dbos.WithWorkflowName(testWorkflow)),
	)
	if err != nil {
		t.Fatalf("create the orchestrator: %v", err)
	}
	return orchestrator
}

// waitForStatus waits for a workflow to reach a status.
func waitForStatus(t *testing.T, orchestrator *Orchestrator, workflowID, want string, budget time.Duration) {
	t.Helper()
	deadline := time.Now().Add(budget)
	last := "unread"
	for time.Now().Before(deadline) {
		handle, err := dbos.RetrieveWorkflow[string](orchestrator.DBOS(), workflowID)
		if err == nil {
			status, err := handle.GetStatus()
			if err == nil {
				last = string(status.Status)
				if last == want {
					return
				}
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("the workflow %s was %q after %s, want %q", workflowID, last, budget, want)
}

// TestBOOP523_TheHealthProbeAnswersForTheSystemDatabase pins the
// probe the health check calls.
//
// The probe has to answer for the system database, not for a flag:
// a context that was launched at boot can still be pointing at a
// database that has since gone away.
func TestBOOP523_TheHealthProbeAnswersForTheSystemDatabase(t *testing.T) {
	ctx := context.Background()
	orchestrator, err := New(ctx, FromEnv(scratchDatabase(t), "boop-receiver-test", DefaultApplicationVersion), quietLogger())
	if err != nil {
		t.Fatalf("create the orchestrator: %v", err)
	}
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	if err := orchestrator.SystemDatabaseReachable(ctx); err != nil {
		t.Errorf("the probe failed against a live system database: %v", err)
	}

	// A nil orchestrator has no system database to reach, and says
	// so instead of reporting a success that was never measured.
	var missing *Orchestrator
	if err := missing.SystemDatabaseReachable(ctx); err == nil {
		t.Error("the probe claimed the system database was reachable with no orchestrator")
	}
}

// TestBOOP523_ADrainThatOverrunsItsWindowIsReported pins the bound.
//
// The pod's termination grace period is finite, and the pod is
// killed when it runs out. A drain that cannot finish inside the
// window has to be reported, not waited on: the receiver has to
// reach the end of its shutdown, and a pod killed mid-drain is the
// outcome the drain exists to avoid.
//
// The drain keeps running after the window closes. DBOS's shutdown
// takes no context, so it cannot be stopped, and the goroutine is
// still a writer to the store when the receiver tears down.
func TestBOOP523_ADrainThatOverrunsItsWindowIsReported(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	release := make(chan struct{})
	defer close(release)

	handle := newDrain(func() error {
		<-release
		return nil
	})
	err := handle.wait(ctx)
	if err == nil {
		t.Fatal("the drain reported success after its window closed")
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("the error does not carry the window's cause: %v", err)
	}
	if handle.finished() {
		t.Error("the drain reported itself finished while it was still running")
	}
}

// TestBOOP523_ADrainThatFinishesInsideItsWindowIsReported pins the
// other arm: a drain that finishes is a drain that says so.
func TestBOOP523_ADrainThatFinishesInsideItsWindowIsReported(t *testing.T) {
	handle := newDrain(func() error { return nil })
	if err := handle.wait(context.Background()); err != nil {
		t.Errorf("the drain reported a failure: %v", err)
	}
	if !handle.finished() {
		t.Error("the drain did not report itself finished after it returned")
	}
}

// TestBOOP523_ADrainThatOutlivesTheWindowIsStillRunning pins the
// teardown order.
//
// The receiver closes its store after the drain. A drain that
// outlived the shutdown window is still running, and it is a
// goroutine that writes to the store: closing the store under it
// loses a run. The receiver asks the orchestrator whether the drain
// is done before it closes the store, and leaves the store open when
// the answer is no.
func TestBOOP523_ADrainThatOutlivesTheWindowIsStillRunning(t *testing.T) {
	release := make(chan struct{})
	orchestrator := &Orchestrator{
		shutdown: func(time.Duration) error {
			<-release
			return nil
		},
	}

	window, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := orchestrator.Shutdown(window, time.Second); err == nil {
		t.Fatal("the drain reported success after its window closed")
	}
	if orchestrator.DrainFinished() {
		t.Error("the orchestrator reported the drain finished while it was still running")
	}

	// The drain ends: the orchestrator says so, and the receiver can
	// close the store.
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if orchestrator.DrainFinished() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Error("the orchestrator never reported the finished drain")
}
