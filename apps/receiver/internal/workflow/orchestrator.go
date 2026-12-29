package workflow

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"
)

// startupTimeout bounds the wait for the system database to answer
// and for the DBOS schema to be ready.
//
// It is the receiver's own boot budget rather than a small number:
// a cold database on a loaded cluster can take a while to accept
// its first connection, and a boot that fails here would restart
// the pod into the same wait. The pod's own start deadline is the
// outer bound.
const startupTimeout = 60 * time.Second

// Orchestrator owns the DBOS context: the durable substrate the
// review pipeline runs on.
//
// The context is created once, at boot, and drained once, at
// shutdown. Everything in between is the phase's business.
type Orchestrator struct {
	dbos dbos.Context
	cfg  Config

	// shutdown drains the DBOS context. It is a field so a test can
	// hold a drain open and prove that a drain which outlives the
	// shutdown window is still reported as running.
	shutdown func(timeout time.Duration) error

	// drainMu guards the drain handle below.
	drainMu sync.Mutex
	// drain is the drain in flight. It is started by the first
	// Shutdown and never replaced: the drain runs once.
	drain *drainHandle
}

// Option is a registration the orchestrator performs before it
// launches.
//
// The registrations are options rather than methods because the
// order matters: a parked workflow is recovered at the launch, and
// the recovery needs the workflow's definition to run it. A
// workflow registered after the launch would be found by the queue
// runner, but the workflows that were parked when the receiver
// stopped would not come back.
type Option func(*registrations)

// registrations is the set of registrations an orchestrator applies
// before its launch.
type registrations struct {
	queues    []queueRegistration
	workflows []workflowRegistration
}

// queueRegistration is one queue and the options it was named with.
type queueRegistration struct {
	name string
	opts []dbos.QueueOption
}

// workflowRegistration is a workflow and the options it was named
// with, kept as a closure so the generic function type survives
// the option.
type workflowRegistration struct {
	register func(dbos.Context)
}

// WithQueue registers a DBOS queue before the launch.
//
// The review queue is what the review workflows run on. Its
// partition key is the tenant/repo pair; ReviewOptions sets the
// partition concurrency from the working-tree mode.
func WithQueue(name string, opts ...dbos.QueueOption) Option {
	return func(r *registrations) {
		r.queues = append(r.queues, queueRegistration{name: name, opts: opts})
	}
}

// WithWorkflow registers a durable workflow before the launch.
func WithWorkflow[P any, R any](fn dbos.Workflow[P, R], opts ...dbos.WorkflowRegistrationOption) Option {
	return func(r *registrations) {
		r.workflows = append(r.workflows, workflowRegistration{
			register: func(ctx dbos.Context) {
				dbos.RegisterWorkflow(ctx, fn, opts...)
			},
		})
	}
}

// New creates the DBOS context and launches it.
//
// A failure here is a boot failure. The receiver reads its
// environment once at boot, so a DBOS configuration that is missing
// or wrong has to fail here, with a named reason, rather than
// surface as a failed delivery an hour later.
//
// The context's root is the caller's context, so the signal that
// stops the receiver stops the orchestrator with it.
func New(ctx context.Context, cfg Config, logger *slog.Logger, opts ...Option) (*Orchestrator, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if logger == nil {
		logger = slog.Default()
	}
	dbosCtx, err := dbos.NewContext(ctx, dbos.Config{
		DatabaseURL:        cfg.SystemDatabaseURL,
		AppName:            cfg.ApplicationName,
		DatabaseSchema:     cfg.Schema,
		ApplicationVersion: cfg.ApplicationVersion,
		// The receiver waits for the system database itself rather
		// than failing on the first connection: a database that is
		// still starting up is a normal condition on a cold
		// cluster, and the pod has a start deadline of its own.
		SystemDBStartupTimeout: startupTimeout,
		// The receiver's logger, so DBOS's own lines land in the
		// receiver's log stream instead of somewhere an operator
		// does not look.
		Logger: logger,
	})
	if err != nil {
		return nil, fmt.Errorf("create the DBOS context: %w", err)
	}
	var regs registrations
	for _, opt := range opts {
		if opt != nil {
			opt(&regs)
		}
	}
	for _, queue := range regs.queues {
		if _, err := dbos.RegisterQueue(dbosCtx, queue.name, queue.opts...); err != nil {
			return nil, fmt.Errorf("register the %q queue: %w", queue.name, err)
		}
	}
	for _, workflow := range regs.workflows {
		workflow.register(dbosCtx)
	}
	if err := dbos.Launch(dbosCtx); err != nil {
		return nil, fmt.Errorf("launch the DBOS context: %w", err)
	}
	return &Orchestrator{
		dbos: dbosCtx,
		cfg:  cfg,
		shutdown: func(timeout time.Duration) error {
			return dbos.Shutdown(dbosCtx, timeout)
		},
	}, nil
}

// DBOS returns the underlying DBOS context.
//
// It is what the phase's enqueue paths and the workflow definitions
// use. It is nil on a nil Orchestrator, so a caller that never got
// one does not have to check twice.
func (o *Orchestrator) DBOS() dbos.Context {
	if o == nil {
		return nil
	}
	return o.dbos
}

// ApplicationName is the application's name in the system tables.
func (o *Orchestrator) ApplicationName() string {
	if o == nil {
		return ""
	}
	return o.cfg.ApplicationName
}

// ApplicationVersion is the pinned application version.
func (o *Orchestrator) ApplicationVersion() string {
	if o == nil {
		return ""
	}
	return o.cfg.ApplicationVersion
}

// Schema is the DBOS system schema.
func (o *Orchestrator) Schema() string {
	if o == nil {
		return ""
	}
	return o.cfg.Schema
}

// SystemDatabaseReachable reports whether the system database
// answers.
//
// The probe is a query against the system tables, not a flag. A
// context that was launched at boot can still be pointing at a
// database that has since gone away, and the health check is the
// place an operator looks when a review stops moving.
//
// The query is the queue list. It touches the system tables, so an
// unreachable database or a missing schema fails it. An empty list
// is a reachable database with no queue registered yet, which is
// the state between this ticket and the one that registers the
// review queue.
func (o *Orchestrator) SystemDatabaseReachable(ctx context.Context) error {
	if o == nil || o.dbos == nil {
		return errors.New("the orchestrator is not running")
	}
	if _, err := dbos.ListQueues(o.dbos); err != nil {
		return fmt.Errorf("the DBOS system database did not answer: %w", err)
	}
	return nil
}

// Shutdown drains the DBOS context.
//
// The drain is bounded twice, and both bounds matter. The timeout
// is the budget DBOS gives each of its own shutdown phases; the
// context bounds how long the receiver waits for the whole drain.
// The receiver's bound is the one that counts: the pod's
// termination grace period is finite, and a drain that overruns it
// is a pod killed mid-drain.
//
// A drained receiver leaves its parked workflows resumable. DBOS
// cancels the in-flight workflows on the way out and leaves their
// rows PENDING, so the next boot under the same application version
// recovers them. That is the property the phase rests on: a
// receiver restart between the Job create and the runner's terminal
// POST costs a resumed step, not a lost run.
//
// The drain runs in its own goroutine, because DBOS's shutdown takes
// no context and cannot be stopped. A drain that outlives the window
// is therefore still running when this returns, and it is a
// goroutine that writes to the store. The caller asks DrainFinished
// before it tears the store down.
func (o *Orchestrator) Shutdown(ctx context.Context, timeout time.Duration) error {
	if o == nil {
		return nil
	}
	return o.startDrain(timeout).wait(ctx)
}

// startDrain starts the drain on the first call and returns the
// handle for it. The drain runs once: a second Shutdown waits for
// the same drain rather than starting another one.
func (o *Orchestrator) startDrain(timeout time.Duration) *drainHandle {
	o.drainMu.Lock()
	defer o.drainMu.Unlock()
	if o.drain == nil {
		shutdown := o.shutdown
		if shutdown == nil {
			shutdown = func(timeout time.Duration) error { return dbos.Shutdown(o.dbos, timeout) }
		}
		o.drain = newDrain(func() error { return shutdown(timeout) })
	}
	return o.drain
}

// DrainFinished reports whether the drain goroutine has returned.
//
// The receiver closes its store after the drain. A drain that is
// still in flight is a goroutine that writes to the store, so the
// store has to stay open until the drain is done. Closing it under a
// live drain loses a run.
func (o *Orchestrator) DrainFinished() bool {
	if o == nil {
		return true
	}
	o.drainMu.Lock()
	handle := o.drain
	o.drainMu.Unlock()
	return handle.finished()
}

// drainHandle is a drain in flight.
//
// The drain runs in its own goroutine so the shutdown window can
// bound the wait for it. DBOS's shutdown takes no context, so the
// drain cannot be stopped when the window closes: it keeps running.
// The handle is how the caller learns that the goroutine is gone.
type drainHandle struct {
	done chan struct{}
	err  error
}

// newDrain runs the drain in its own goroutine.
func newDrain(drain func() error) *drainHandle {
	handle := &drainHandle{done: make(chan struct{})}
	go func() {
		defer close(handle.done)
		handle.err = drain()
	}()
	return handle
}

// finished reports whether the drain goroutine has returned.
func (h *drainHandle) finished() bool {
	if h == nil {
		return true
	}
	select {
	case <-h.done:
		return true
	default:
		return false
	}
}

// wait waits for the drain to finish, and gives up when the window
// closes.
//
// The window is the pod's termination grace period, and the pod is
// killed when it runs out. A drain that cannot finish inside it is
// reported rather than waited on: the receiver has to reach the end
// of its shutdown, and a pod killed mid-drain is the outcome the
// drain exists to avoid.
func (h *drainHandle) wait(ctx context.Context) error {
	select {
	case <-h.done:
		if h.err != nil {
			return fmt.Errorf("drain the DBOS context: %w", h.err)
		}
		return nil
	case <-ctx.Done():
		return fmt.Errorf("the DBOS drain did not finish inside the shutdown window: %w", ctx.Err())
	}
}
