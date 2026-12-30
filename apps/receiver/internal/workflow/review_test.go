package workflow

// BOOP-525: the review workflow owns a run. These tests drive it through
// DBOS directly — no HTTP handler and no cluster Job — the way the ticket
// requires. The submit edge is a recording fake; the reconcile side uses
// a recording fake store for the contract assertions and a real store for
// the pending-row tests.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

// reviewIntentForTest is the intent the workflow is driven with. Its
// JobName is the run id the topic and the receive hang off.
func reviewIntentForTest() webhook.ReviewIntent {
	return webhook.ReviewIntent{
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "widgets",
		PRNumber:       7,
		HeadSHA:        "aaaaaaa",
		BaseRef:        "main",
		Profile:        store.ProfileReview,
		ReviewNumber:   1,
		Reason:         "pull_request.opened",
		InstallationID: 12345,
	}
}

// fakeSubmitEdge models the shared submit service's contract: the first
// call creates the Job and reports "accepted"; a re-run after a crash
// finds it already there and reports "duplicate". It records the order
// of the steps the real service owns so the test can assert that step 1
// delegated rather than rebuilt them.
type fakeSubmitEdge struct {
	mu       sync.Mutex
	jobs     map[string]bool
	order    []string
	calls    int
	creates  int
	deadline int64
	err      error
}

func newFakeSubmitEdge(deadline int64) *fakeSubmitEdge {
	return &fakeSubmitEdge{jobs: map[string]bool{}, deadline: deadline}
}

func (f *fakeSubmitEdge) SubmitIntent(_ context.Context, intent webhook.ReviewIntent) (webhook.Submission, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.err != nil {
		return webhook.Submission{}, f.err
	}
	// The ordering the real submit service establishes. The fake does
	// not invent it; it models it so the workflow test can assert that
	// step 1 went through the submit edge.
	f.order = append(f.order, "runs", "lease")
	name := intent.JobName()
	outcome := "accepted"
	if f.jobs[name] {
		outcome = "duplicate"
	} else {
		f.jobs[name] = true
		f.creates++
		f.order = append(f.order, "job")
	}
	return webhook.Submission{
		JobName:               name,
		Outcome:               outcome,
		ActiveDeadlineSeconds: f.deadline,
	}, nil
}

// recordingStore implements ReviewStore. It records the reconcile
// writes in order and can hold a pending row for the clear assertions.
type recordingStore struct {
	mu       sync.Mutex
	order    []string
	status   store.RunStatus
	attempt  string
	cleared  [3]string
	pending  map[string]string // run id -> head sha
	failAt   string
}

func newRecordingStore() *recordingStore {
	return &recordingStore{pending: map[string]string{}}
}

func (s *recordingStore) UpdateRunStatus(_ context.Context, id string, status store.RunStatus, _ *time.Time, _ *int64, _ string) (store.Run, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.order = append(s.order, "status")
	if s.failAt == "status" {
		return store.Run{}, errors.New("status write failed")
	}
	s.status = status
	return store.Run{ID: id, Status: status}, nil
}

func (s *recordingStore) FinishLatestRunAttempt(_ context.Context, _ string, status string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.order = append(s.order, "attempt")
	if s.failAt == "attempt" {
		return errors.New("attempt write failed")
	}
	s.attempt = status
	return nil
}

func (s *recordingStore) DeletePendingReview(_ context.Context, owner, repo string, prNumber int, headSHA string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.order = append(s.order, "clear")
	if s.failAt == "clear" {
		return errors.New("clear failed")
	}
	s.cleared = [3]string{owner, repo, headSHA}
	delete(s.pending, fmt.Sprintf("%s/%s#%d", owner, repo, prNumber))
	return nil
}

func (s *recordingStore) ParkedCleanup(_ context.Context, runID string, owner, repo string, prNumber int, headSHA string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.order = append(s.order, "parked-cleanup")
	s.status = store.StatusCanceled
	// Record the clear like DeletePendingReview does, for assertions.
	s.cleared = [3]string{owner, repo, headSHA}
	delete(s.pending, fmt.Sprintf("%s/%s#%d", owner, repo, prNumber))
	_ = runID // recorded via s.status
	return nil
}

// startReviewOrchestrator launches an orchestrator with the review queue
// and workflow registered against a database of its own.
func startReviewOrchestrator(t *testing.T, dsn string, submit SubmitEdge, s ReviewStore) *Orchestrator {
	t.Helper()
	orchestrator, err := New(context.Background(), FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		ReviewOptions(submit, s, webhook.RepoModeShared, false)...)
	if err != nil {
		t.Fatalf("create the review orchestrator: %v", err)
	}
	return orchestrator
}

// startReviewOrchestratorDBOS is like startReviewOrchestrator but enables
// the DBOS orchestrator flag so the workflow cleans up parked submissions.
func startReviewOrchestratorDBOS(t *testing.T, dsn string, submit SubmitEdge, s ReviewStore) *Orchestrator {
	t.Helper()
	orchestrator, err := New(context.Background(), FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(),
		ReviewOptions(submit, s, webhook.RepoModeShared, true)...)
	if err != nil {
		t.Fatalf("create the DBOS review orchestrator: %v", err)
	}
	return orchestrator
}

// enqueueReview starts the workflow with the given id. The partition key
// is mandatory: an enqueue without one stays ENQUEUED and is never
// dequeued (DBOS spike check 5).
func enqueueReview(t *testing.T, orchestrator *Orchestrator, workflowID string, intent webhook.ReviewIntent) dbos.WorkflowHandle[TerminalOutcome] {
	t.Helper()
	handle, err := dbos.Enqueue[TerminalOutcome, webhook.ReviewIntent](orchestrator.DBOS(),
		ReviewQueue, ReviewWorkflowName, intent,
		dbos.WithEnqueueWorkflowID(workflowID),
		dbos.WithEnqueueQueuePartitionKey(ReviewPartitionKey(intent)),
	)
	if err != nil {
		t.Fatalf("enqueue the review workflow: %v", err)
	}
	return handle
}

// waitForSubmit blocks until the submit edge has been called `want`
// times. It proves step 1 ran before the terminal POST is sent.
func waitForSubmit(t *testing.T, submit *fakeSubmitEdge, want int) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		submit.mu.Lock()
		got := submit.calls
		submit.mu.Unlock()
		if got >= want {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("the submit edge was called %d times, want %d", submit.calls, want)
}

// TestBOOP525_TheReceiveTimeoutComesFromTheJobDeadline pins the
// derivation: a first review, a re-review, and a tenant override each
// get their own wait, not one constant.
func TestBOOP525_TheReceiveTimeoutComesFromTheJobDeadline(t *testing.T) {
	for _, deadline := range []int64{1800, 2700, 900, 3600} {
		want := time.Duration(deadline)*time.Second + terminalSlack
		if got := ReceiveTimeout(deadline); got != want {
			t.Errorf("ReceiveTimeout(%d) = %s, want %s", deadline, got, want)
		}
		if got := ReceiveTimeout(deadline); got <= time.Duration(deadline)*time.Second {
			t.Errorf("ReceiveTimeout(%d) does not include slack", deadline)
		}
	}
	if ReceiveTimeout(1800) == ReceiveTimeout(2700) {
		t.Error("a first review and a re-review got the same wait")
	}
}

// TestBOOP525_TheTopicIsDerivedFromTheRunID pins the step-2 routing.
func TestBOOP525_TheTopicIsDerivedFromTheRunID(t *testing.T) {
	intent := reviewIntentForTest()
	runID := intent.JobName()
	topic := TerminalTopic(runID)
	if topic != TerminalTopic(runID) {
		t.Error("the topic is not deterministic")
	}
	if !strings.Contains(topic, runID) {
		t.Errorf("topic %q does not carry the run id %q", topic, runID)
	}
	if topic == TerminalTopic("another-run") {
		t.Error("two runs share a topic")
	}
}

// TestBOOP525_AnInvalidTerminalStatusIsRefused pins the verification in
// step 3. A non-terminal message must not be recorded as the run's end.
func TestBOOP525_AnInvalidTerminalStatusIsRefused(t *testing.T) {
	for _, bad := range []string{"", "running", "pending", "sideways"} {
		if got, err := parseTerminalStatus(bad); err == nil {
			t.Errorf("parseTerminalStatus(%q) = %q, want an error", bad, got)
		}
	}
	if got, err := parseTerminalStatus("succeeded"); err != nil || got != store.StatusSucceeded {
		t.Errorf("parseTerminalStatus(succeeded) = %q/%v", got, err)
	}
	if got, err := parseTerminalStatus("failed"); err != nil || got != store.StatusFailed {
		t.Errorf("parseTerminalStatus(failed) = %q/%v", got, err)
	}
	if got, err := parseTerminalStatus("canceled"); err != nil || got != store.StatusCanceled {
		t.Errorf("parseTerminalStatus(canceled) = %q/%v", got, err)
	}
}

// TestBOOP525_TheWorkflowSubmitsWaitsAndReconciles drives the whole
// workflow through DBOS and asserts both sides of all three steps.
func TestBOOP525_TheWorkflowSubmitsWaitsAndReconciles(t *testing.T) {
	ctx := context.Background()
	dsn, _ := receiverDatabase(t)
	submit := newFakeSubmitEdge(1800)
	reconcile := newRecordingStore()
	orchestrator := startReviewOrchestrator(t, dsn, submit, reconcile)
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	intent := reviewIntentForTest()
	const workflowID = "review-boop525-happy"
	handle := enqueueReview(t, orchestrator, workflowID, intent)

	waitForSubmit(t, submit, 1)

	// The runner's terminal POST arrives on the run's topic.
	if err := dbos.Send(orchestrator.DBOS(), workflowID, "succeeded", TerminalTopic(intent.JobName())); err != nil {
		t.Fatalf("send the terminal status: %v", err)
	}
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("the workflow did not finish: %v", err)
	}
	if outcome.RunID != intent.JobName() || outcome.Status != string(store.StatusSucceeded) {
		t.Errorf("outcome = %+v, want %s/%s", outcome, intent.JobName(), store.StatusSucceeded)
	}

	submit.mu.Lock()
	defer submit.mu.Unlock()
	if submit.calls != 1 || submit.creates != 1 {
		t.Errorf("submit calls = %d, creates = %d, want 1/1", submit.calls, submit.creates)
	}
	if want := []string{"runs", "lease", "job"}; !equalStrings(submit.order, want) {
		t.Errorf("submit order = %v, want %v", submit.order, want)
	}
	reconcile.mu.Lock()
	defer reconcile.mu.Unlock()
	if want := []string{"status", "status", "attempt", "clear"}; !equalStrings(reconcile.order, want) {
		t.Errorf("reconcile order = %v, want %v", reconcile.order, want)
	}
	if reconcile.status != store.StatusSucceeded || reconcile.attempt != store.RunAttemptPassed {
		t.Errorf("recorded = %q/%q, want succeeded/passed", reconcile.status, reconcile.attempt)
	}
	if want := [3]string{intent.Owner, intent.Repo, intent.HeadSHA}; reconcile.cleared != want {
		t.Errorf("cleared = %v, want %v", reconcile.cleared, want)
	}
}

// TestBOOP525_AResubmittedStepSeesOneJob is the idempotency contract the
// workflow's step 1 relies on: a re-run after a crash finds the Job
// already there, creates nothing, and still reports success.
func TestBOOP525_AResubmittedStepSeesOneJob(t *testing.T) {
	ctx := context.Background()
	intent := reviewIntentForTest()
	submit := newFakeSubmitEdge(2700)
	for i := 0; i < 2; i++ {
		sub, err := submit.SubmitIntent(ctx, intent)
		if err != nil {
			t.Fatalf("submit attempt %d: %v", i+1, err)
		}
		want := "accepted"
		if i == 1 {
			want = "duplicate"
		}
		if sub.Outcome != want || sub.JobName != intent.JobName() {
			t.Errorf("submit attempt %d = %+v, want %s/%s", i+1, sub, want, intent.JobName())
		}
	}
	if submit.calls != 2 || submit.creates != 1 {
		t.Errorf("calls = %d, creates = %d, want 2/1", submit.calls, submit.creates)
	}
}

// TestBOOP525_AFailedSubmitLeavesThePendingRow is asserted against a
// real store: the workflow must not clear the coalesced push when step 1
// failed and no Job was submitted.
func TestBOOP525_AFailedSubmitLeavesThePendingRow(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)
	intent := reviewIntentForTest()
	pending := store.PendingReview{
		TenantID:       intent.TenantID,
		Owner:          intent.Owner,
		Repo:           intent.Repo,
		PRNumber:       intent.PRNumber,
		HeadSHA:        intent.HeadSHA,
		BaseRef:        intent.BaseRef,
		InstallationID: intent.InstallationID,
	}
	if err := st.UpsertPendingReview(ctx, pending); err != nil {
		t.Fatalf("seed the pending review: %v", err)
	}
	submit := newFakeSubmitEdge(1800)
	submit.err = errors.New("the submit failed")
	reconcile := newRecordingStore()
	orchestrator := startReviewOrchestrator(t, dsn, submit, reconcile)
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	handle := enqueueReview(t, orchestrator, "review-boop525-failed-submit", intent)
	if _, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second)); err == nil {
		t.Fatal("the workflow succeeded after a failed submit")
	}
	// No terminal POST: a failed submit has no Job to post from.

	if _, err := st.GetPendingReview(ctx, intent.Owner, intent.Repo, intent.PRNumber); err != nil {
		t.Errorf("the pending row was lost after a failed submit: %v", err)
	}
	reconcile.mu.Lock()
	defer reconcile.mu.Unlock()
	if reconcile.status != store.StatusFailed {
		t.Errorf("submit failure status = %q, want failed", reconcile.status)
	}
	if reconcile.attempt != "" || reconcile.cleared != ([3]string{}) {
		t.Errorf("the reconcile step ran after a failed submit: order=%v attempt=%q cleared=%v",
			reconcile.order, reconcile.attempt, reconcile.cleared)
	}
}

// TestAParkedSubmissionIsNonTerminalAndLeavesThePendingRow pins the
// outcomeQueued contract: a held Lease, tenant budget, or same-stack
// denial parks the review with ErrSubmissionParked. There is no Job to
// wait on and no submit failure to project, so the workflow ends
// cleanly and pr_pending_reviews stays intact for the queue drain.
func TestAParkedSubmissionIsNonTerminalAndLeavesThePendingRow(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)
	intent := reviewIntentForTest()
	pending := store.PendingReview{
		TenantID:       intent.TenantID,
		Owner:          intent.Owner,
		Repo:           intent.Repo,
		PRNumber:       intent.PRNumber,
		HeadSHA:        intent.HeadSHA,
		BaseRef:        intent.BaseRef,
		InstallationID: intent.InstallationID,
	}
	if err := st.UpsertPendingReview(ctx, pending); err != nil {
		t.Fatalf("seed the pending review: %v", err)
	}
	submit := newFakeSubmitEdge(1800)
	submit.err = fmt.Errorf("submit intent: the review is parked (lease): %w", webhook.ErrSubmissionParked)
	reconcile := newRecordingStore()
	orchestrator := startReviewOrchestrator(t, dsn, submit, reconcile)
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	handle := enqueueReview(t, orchestrator, "review-parked-submission", intent)
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("a parked submission must end the workflow cleanly: %v", err)
	}
	if outcome != (TerminalOutcome{}) {
		t.Errorf("outcome = %+v, want the zero outcome", outcome)
	}
	waitForSubmit(t, submit, 1)
	submit.mu.Lock()
	calls, creates := submit.calls, submit.creates
	submit.mu.Unlock()
	if calls != 1 || creates != 0 {
		t.Errorf("submit calls = %d, creates = %d, want 1/0", calls, creates)
	}

	if _, err := st.GetPendingReview(ctx, intent.Owner, intent.Repo, intent.PRNumber); err != nil {
		t.Errorf("the pending row was lost after a parked submission: %v", err)
	}
	reconcile.mu.Lock()
	defer reconcile.mu.Unlock()
	if len(reconcile.order) != 0 {
		t.Errorf("store writes after a parked submission: order=%v status=%q cleared=%v",
			reconcile.order, reconcile.status, reconcile.cleared)
	}
}

// TestBOOP1659_AParkedSubmissionInDBOSModeCleansUpRunAndPendingRow
// is the DBOS-mode counterpart of TestAParkedSubmissionIsNonTerminalAndLeavesThePendingRow.
// In non-DBOS mode the queue drain eventually dispatches a parked review,
// so the pending row is left intact. In DBOS mode the queue drain does not
// run, so a parked submission would strand the run (stuck in queued) and the
// pending row forever. The workflow cleans both up by transitioning the run
// to StatusCanceled and deleting the pending row, so a later push or
// "Review now" starts a review without operator action.
func TestBOOP1659_AParkedSubmissionInDBOSModeCleansUpRunAndPendingRow(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)
	intent := reviewIntentForTest()
	const workflowID = "review-parked-dbos-cleanup"

	// Seed the queued run AND the pending review the way the HTTP path
	// does before enqueueing the workflow. Without a real runs row, the
	// cancel write would return ErrUnknownRun and never prove the run
	// transition this change is named for.
	seedQueuedRunForProjection(t, ctx, st, intent, workflowID)

	// The submit edge returns ErrSubmissionParked, the way a held Lease
	// or a tenant-budget denial does.
	parkErr := fmt.Errorf("submit intent: the review is parked (lease): %w", webhook.ErrSubmissionParked)
	fakeSubmit := &fakeSubmitEdgeThatParks{err: parkErr}

	// Use the real store so ParkedCleanup actually transitions the run
	// and removes the pending row in the real DB.
	orchestrator := startReviewOrchestratorDBOS(t, dsn, fakeSubmit, st)
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	handle := enqueueReview(t, orchestrator, workflowID, intent)
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("a parked submission must end the workflow cleanly: %v", err)
	}
	if outcome != (TerminalOutcome{}) {
		t.Errorf("outcome = %+v, want the zero outcome", outcome)
	}

	// The stranded run must be canceled with the parked reason.
	run, err := st.GetRun(ctx, intent.JobName())
	if err != nil {
		t.Fatalf("read the parked run: %v", err)
	}
	if run.Status != store.StatusCanceled {
		t.Errorf("run status = %q, want %q", run.Status, store.StatusCanceled)
	}
	if !strings.Contains(run.Error, "parked: review was not submitted") {
		t.Errorf("run error = %q, want the parked cleanup reason", run.Error)
	}

	// The pending row must be gone so a later push starts fresh.
	if _, err := st.GetPendingReview(ctx, intent.Owner, intent.Repo, intent.PRNumber); !errors.Is(err, store.ErrUnknownPendingReview) {
		t.Errorf("pending row survived after DBOS-mode parked cleanup: %v", err)
	}
}

// fakeSubmitEdgeThatParks is a fake submit edge that always returns
// ErrSubmissionParked.
type fakeSubmitEdgeThatParks struct {
	err error
}

func (f *fakeSubmitEdgeThatParks) SubmitIntent(_ context.Context, intent webhook.ReviewIntent) (webhook.Submission, error) {
	return webhook.Submission{}, f.err
}

// TestBOOP525_TheParkedWorkflowResumesAfterARestart proves the durable
// property: the workflow parks on the receive, the receiver drains, and
// a fresh orchestrator on the same version completes it when the
// terminal POST arrives.
func TestBOOP525_TheParkedWorkflowResumesAfterARestart(t *testing.T) {
	ctx := context.Background()
	dsn, _ := receiverDatabase(t)
	intent := reviewIntentForTest()
	const workflowID = "review-boop525-restart"

	first := startReviewOrchestrator(t, dsn, newFakeSubmitEdge(1800), newRecordingStore())
	_ = enqueueReview(t, first, workflowID, intent)
	waitForStatus(t, first, workflowID, "PENDING", 30*time.Second)

	drainCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := first.Shutdown(drainCtx, 10*time.Second); err != nil {
		t.Fatalf("drain the orchestrator: %v", err)
	}

	// A fresh process, same application version: the workflow is
	// recovered from the system database, not re-enqueued.
	secondSubmit := newFakeSubmitEdge(1800)
	secondReconcile := newRecordingStore()
	second := startReviewOrchestrator(t, dsn, secondSubmit, secondReconcile)
	defer func() { _ = second.Shutdown(ctx, 10*time.Second) }()

	resumed, err := dbos.RetrieveWorkflow[TerminalOutcome](second.DBOS(), workflowID)
	if err != nil {
		t.Fatalf("address the parked workflow after the restart: %v", err)
	}
	if err := dbos.Send(second.DBOS(), workflowID, "failed", TerminalTopic(intent.JobName())); err != nil {
		t.Fatalf("send the terminal status after the restart: %v", err)
	}
	outcome, err := resumed.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("the recovered workflow did not finish: %v", err)
	}
	if outcome.RunID != intent.JobName() || outcome.Status != string(store.StatusFailed) {
		t.Errorf("outcome = %+v, want %s/failed", outcome, intent.JobName())
	}
	secondReconcile.mu.Lock()
	defer secondReconcile.mu.Unlock()
	if secondReconcile.status != store.StatusFailed || secondReconcile.attempt != store.RunAttemptFailed {
		t.Errorf("recorded = %q/%q, want failed/failed", secondReconcile.status, secondReconcile.attempt)
	}
}

// duplicateSubmitEdge always returns the outcome a crash retry sees:
// the Job already exists. It isolates the workflow's "duplicate" arm so
// dropping that arm cannot pass every other workflow test again.
type duplicateSubmitEdge struct {
	mu    sync.Mutex
	calls int
}

func (d *duplicateSubmitEdge) SubmitIntent(_ context.Context, intent webhook.ReviewIntent) (webhook.Submission, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.calls++
	return webhook.Submission{
		JobName:               intent.JobName(),
		Outcome:               "duplicate",
		ActiveDeadlineSeconds: 1800,
	}, nil
}

// TestBOOP525_ADuplicateOutcomeStillParksAndReconciles drives the whole
// workflow with a submit edge that reports "duplicate" and asserts the
// composed path still reaches the receive and the reconcile step.
func TestBOOP525_ADuplicateOutcomeStillParksAndReconciles(t *testing.T) {
	ctx := context.Background()
	dsn, _ := receiverDatabase(t)
	submit := &duplicateSubmitEdge{}
	reconcile := newRecordingStore()
	orchestrator := startReviewOrchestrator(t, dsn, submit, reconcile)
	defer func() { _ = orchestrator.Shutdown(ctx, 10*time.Second) }()

	intent := reviewIntentForTest()
	const workflowID = "review-boop525-duplicate-outcome"
	handle := enqueueReview(t, orchestrator, workflowID, intent)

	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		submit.mu.Lock()
		called := submit.calls
		submit.mu.Unlock()
		if called >= 1 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	submit.mu.Lock()
	if submit.calls != 1 {
		submit.mu.Unlock()
		t.Fatalf("the duplicate submit edge was called %d times, want 1", submit.calls)
	}
	submit.mu.Unlock()

	if err := dbos.Send(orchestrator.DBOS(), workflowID, "succeeded", TerminalTopic(intent.JobName())); err != nil {
		t.Fatalf("send the terminal status: %v", err)
	}
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("the workflow did not finish after a duplicate submit: %v", err)
	}
	if outcome.RunID != intent.JobName() || outcome.Status != string(store.StatusSucceeded) {
		t.Errorf("outcome = %+v, want %s/succeeded", outcome, intent.JobName())
	}
	reconcile.mu.Lock()
	defer reconcile.mu.Unlock()
	if want := []string{"status", "status", "attempt", "clear"}; !equalStrings(reconcile.order, want) {
		t.Errorf("reconcile order = %v, want %v", reconcile.order, want)
	}
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// The real store satisfies the reconcile interface the runner takes.
var _ ReviewStore = (*store.Store)(nil)
