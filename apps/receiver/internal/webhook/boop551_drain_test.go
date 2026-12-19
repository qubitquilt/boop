package webhook

// BOOP-551: the tenant-scoped drain.
//
// The tenant drain is the budget's release valve: a review the
// tenant's budget refused waits in pr_pending_reviews, and this
// drain starts it when a slot frees. Its sibling, the per-repo
// drain of the shared mode, has a suite of its own; this file is the
// tenant drain's.
//
// Three things have to hold together, and each one is a separate
// way the feature could silently stop working:
//
//   - the drain starts a queued review and clears the row;
//   - the RECONCILER calls the drain, and calls it for the right
//     tenant;
//   - the shared mode does NOT run the tenant drain at all, because
//     the budget is only consulted in the isolated mode and a
//     budget-gated drain would be more restrictive than the Lease.
//
// Two more, both about the drain's cost: it shares the tick's
// budget with every other tenant, and it rotates the tenant order so
// the tenant that loses the tick is a different one every time.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// faultingCloser is the parked-run close that refuses to cancel.
//
// It embeds the real store, so the read and the supersede link are
// the production ones and only the cancel write fails.
type faultingCloser struct {
	*store.Store
	fail bool
}

func (c faultingCloser) UpdateRunStatus(ctx context.Context, id string, status store.RunStatus, endedAt *time.Time, durationMS *int64, errMsg string) (store.Run, error) {
	if c.fail {
		return store.Run{}, errors.New("the store refused the cancel")
	}
	return c.Store.UpdateRunStatus(ctx, id, status, endedAt, durationMS, errMsg)
}

// tenantQueueHandler wires a handler for the tenant drain: the
// shared-mode queue fixtures, plus the isolated mode.
func tenantQueueHandler(t *testing.T, heads map[int]string) *Handler {
	t.Helper()
	return tenantQueueHandlerWithServerErrors(t, heads, nil)
}

// tenantQueueHandlerWithServerErrors adds the pull requests whose
// read fails for a reason that is not "the pull request is gone".
func tenantQueueHandlerWithServerErrors(t *testing.T, heads map[int]string, serverErrorPRs map[int]bool) *Handler {
	t.Helper()
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	h.cfg.RepoMode = RepoModeIsolated
	seedQueueTenant(t, h)
	mgr, _ := queueGHManagerWithServerErrors(t, heads, serverErrorPRs)
	h.ghClient = mgr
	return h
}

// The drain starts one queued review: the oldest, and only one.
func TestBOOP551_TheTenantDrainStartsOneQueuedReview(t *testing.T) {
	ctx := context.Background()
	h := tenantQueueHandler(t, map[int]string{8: queueSHA8, 9: queueSHA9})
	seedQueuedPR(t, h, 8, queueSHA8)
	time.Sleep(time.Millisecond)
	seedQueuedPR(t, h, 9, queueSHA9)

	h.drainQueuedReviewForTenant(ctx, "acme", map[string]bool{}, queueTenantDrainBudget)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want exactly one dispatch", len(jobs.Items))
	}
	if want := queueJobName(8, queueSHA8); jobs.Items[0].Name != want {
		t.Errorf("job = %q, want %q (the oldest queued review)", jobs.Items[0].Name, want)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 8); err == nil {
		t.Error("the dispatched row must be cleared")
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 9); err != nil {
		t.Errorf("the next queued review must survive for the next tick: %v", err)
	}
}

// The drain reviews the pull request's CURRENT head, and the Job it
// dispatches carries the pull request's title and body: they become
// the Job's PR_TITLE and PR_BODY, which the runner reads as prompt
// inputs. A drain that omitted them ran every review with an empty
// prompt context.
//
// The other two fields of the pull request's context - the default
// branch and the reviewed author - feed the stack plan instead, and
// they are pinned where the drain builds them:
// TestBOOP551_TheQueuedSubmitArgsCarryThePullRequestsContext.
func TestBOOP551_TheTenantDrainCarriesThePullRequestsContext(t *testing.T) {
	ctx := context.Background()
	h := tenantQueueHandler(t, map[int]string{8: queueSHA8})
	seedQueuedPR(t, h, 8, queueSHA8)

	h.drainQueuedReviewForTenant(ctx, "acme", map[string]bool{}, queueTenantDrainBudget)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1", len(jobs.Items))
	}
	env := map[string]string{}
	for _, e := range jobs.Items[0].Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	if env["PR_TITLE"] == "" {
		t.Errorf("the dispatched Job carries no PR_TITLE: the drain dropped the pull request's title")
	}
	if env["PR_BODY"] == "" {
		t.Errorf("the dispatched Job carries no PR_BODY: the drain dropped the pull request's body")
	}
}

// The drain's submission carries the pull request's whole context.
//
// The title and the body become the Job's PR_TITLE and PR_BODY, and
// the default branch and the reviewed author feed the stack plan.
// A drain that dropped any of them ran every review with an empty
// prompt context - or with a stack plan resolved from the wrong
// branch.
//
// This is where the drain builds the arguments, so this is where
// they are pinned.
func TestBOOP551_TheQueuedSubmitArgsCarryThePullRequestsContext(t *testing.T) {
	pending := store.PendingReview{
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       42,
		HeadSHA:        "0123456789abcdef0123456789abcdef01234567",
		BaseRef:        "feature",
		InstallationID: 7,
	}
	current := &boopgithub.PullRequest{
		Number:        42,
		HeadSHA:       "fedcba9876543210fedcba9876543210fedcba98",
		BaseRef:       "feature",
		DefaultBranch: "main",
		Title:         "the title",
		Body:          "the body",
		AuthorLogin:   "alice",
	}
	args := queuedSubmitArgs(pending, current)
	if args.prTitle != "the title" {
		t.Errorf("the title = %q, want %q", args.prTitle, "the title")
	}
	if args.prBody != "the body" {
		t.Errorf("the body = %q, want %q", args.prBody, "the body")
	}
	if args.defaultBranch != "main" {
		t.Errorf("the default branch = %q, want %q", args.defaultBranch, "main")
	}
	if args.prAuthorLogin != "alice" {
		t.Errorf("the reviewed author = %q, want %q", args.prAuthorLogin, "alice")
	}
	// The head is the pull request's CURRENT head, not the queued
	// row's: a superseded SHA is never reviewed.
	if args.headSHA != current.HeadSHA {
		t.Errorf("the head = %q, want the pull request's current head %q", args.headSHA, current.HeadSHA)
	}
}

// The reconciler calls the drain.
//
// This is the wiring the feature lives or dies by: without it, a
// review the budget refused waits for ever. The drain finds the
// tenant in the queue - a tenant whose budget blocked a submission
// has no Job of its own, so nothing else would ever wake it.
func TestBOOP551_TheReconcilerDrainsTheTenantsQueue(t *testing.T) {
	ctx := context.Background()
	h := tenantQueueHandler(t, map[int]string{8: queueSHA8})
	// The queued review belongs to a SECOND repository of the tenant,
	// so the shared mode's per-repo drain cannot start it - only the
	// tenant drain can. A test that used the finished job's own
	// repository would pass on the per-repo drain and prove nothing
	// about the tenant one.
	seedQueuedPRForRepo(t, h, "acme", "other", 8, queueSHA8)

	// A finished review for the tenant. The drain finds the tenant
	// in the queue, so the Job's own annotations are not what wakes
	// it - but the reconciler still has to run the drain, and this
	// is the Job it runs it for.
	job := settledQueueJob()
	job.Annotations["boop/tenant"] = "acme"
	if _, err := h.kube.BatchV1().Jobs("dev-tools").Create(ctx, job, metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed the finished job: %v", err)
	}

	h.reconcileJobsOnce(ctx)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	dispatched := 0
	for _, j := range jobs.Items {
		if j.Annotations["boop/repo"] == "other" {
			dispatched++
		}
	}
	if dispatched != 1 {
		t.Errorf("the reconciler dispatched the tenant's queued review %d times, want 1", dispatched)
	}
}

// The shared mode does not run the tenant drain.
//
// The budget is only consulted in the isolated mode. In the shared
// mode the per-repo Lease is the limiter, and a budget-gated drain
// would be MORE restrictive than it: the budget counts the tenant's
// runs across all of its repositories, so a solo tenant with two
// repositories would lose the second repository's concurrent review.
//
// The discriminator is a queued review in a DIFFERENT repository. The
// shared mode's own per-repo drain dispatches the finished
// repository's queued review - that is its job - but it never reaches
// across repositories, so only the tenant drain could start the other
// repository's review.
func TestBOOP551_TheSharedModeDoesNotRunTheTenantDrain(t *testing.T) {
	ctx := context.Background()
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	// The shared mode, named as the test names it. The empty value
	// behaves the same today, but a default that normalises to the
	// shared mode would silently change what this test covers.
	h.cfg.RepoMode = RepoModeShared
	seedQueueTenant(t, h)
	h.ghClient = queueGHManager(t, map[int]string{8: queueSHA8})
	// The queued review belongs to another repository of the same
	// tenant.
	seedQueuedPRForRepo(t, h, "acme", "other", 8, queueSHA8)

	job := settledQueueJob()
	job.Annotations["boop/tenant"] = "acme"
	if _, err := h.kube.BatchV1().Jobs("dev-tools").Create(ctx, job, metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed the finished job: %v", err)
	}

	h.reconcileJobsOnce(ctx)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	for _, j := range jobs.Items {
		if j.Annotations["boop/repo"] == "other" {
			t.Errorf("the shared mode dispatched another repository's review through the tenant drain: %q", j.Name)
		}
	}
}

// The isolated mode DOES reach across repositories: the tenant drain
// is the one that starts a queued review in a repository whose own
// Lease was never released.
//
// This one drives the DRAIN, not the reconciler: the reconciler's own
// call is the subject of the test above, and a test that only ever
// asserted the two together would let either of them break without
// the other noticing.
func TestBOOP551_TheIsolatedModeDrainsAcrossRepositories(t *testing.T) {
	ctx := context.Background()
	h := tenantQueueHandler(t, map[int]string{8: queueSHA8})
	seedQueuedPRForRepo(t, h, "acme", "other", 8, queueSHA8)

	h.drainQueuedReviewForTenant(ctx, "acme", map[string]bool{}, queueTenantDrainBudget)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	dispatched := 0
	for _, j := range jobs.Items {
		if j.Annotations["boop/repo"] == "other" {
			dispatched++
		}
	}
	if dispatched != 1 {
		t.Errorf("the isolated mode dispatched %d reviews for the other repository, want 1", dispatched)
	}
}

// A submission the tenant's budget refuses is parked.
//
// The budget is the admission control, so a submission over it has
// to wait rather than run: the review is not lost, GitHub stops
// redelivering, and the tenant's drain starts it when a slot frees.
func TestBOOP551_ABudgetRefusalParksTheSubmission(t *testing.T) {
	ctx := context.Background()
	h := tenantQueueHandler(t, map[int]string{8: queueSHA8})
	seedQueueLease(t, h, "")

	// The tenant's only slot is taken by a run that is already
	// in flight.
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID:       "boop-review-acme-boop-busy",
		Owner:    "acme",
		Repo:     "boop",
		PRNumber: 7,
		TenantID: "acme",
		Facet:    store.ProfileReview,
		Status:   store.StatusRunning,
	}); err != nil {
		t.Fatalf("seed the busy run: %v", err)
	}

	submitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	w := httptest.NewRecorder()
	accepted, err := h.submitJob(submitCtx, w, queueArgs(8, queueSHA8))
	if err != nil {
		t.Fatalf("submitJob: %v", err)
	}
	if accepted {
		t.Fatal("a parked submission must not run user-visible side effects")
	}
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", w.Code, w.Body.String())
	}
	var ack struct {
		Status string `json:"status"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	if ack.Status != "queued" {
		t.Errorf("ack status = %q, want queued", ack.Status)
	}
	if ack.Detail != "budget" {
		t.Errorf("ack detail = %q, want budget", ack.Detail)
	}

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("jobs = %d, want 0: the budget refused the submission", len(jobs.Items))
	}
	pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 8)
	if err != nil {
		t.Fatalf("the refused submission was not parked: %v", err)
	}
	if pending.HeadSHA != queueSHA8 {
		t.Errorf("parked head = %q, want %q", pending.HeadSHA, queueSHA8)
	}
}

// The tenant's drain must not start a second review while the tenant
// is at its budget.
func TestBOOP551_TheTenantDrainRespectsTheBudget(t *testing.T) {
	ctx := context.Background()
	h := tenantQueueHandler(t, map[int]string{8: queueSHA8, 9: queueSHA9})
	seedQueuedPR(t, h, 8, queueSHA8)

	// The tenant's only slot is taken.
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID:       "boop-review-acme-boop-busy",
		Owner:    "acme",
		Repo:     "boop",
		PRNumber: 7,
		TenantID: "acme",
		Facet:    store.ProfileReview,
		Status:   store.StatusRunning,
	}); err != nil {
		t.Fatalf("seed the busy run: %v", err)
	}

	h.drainQueuedReviewForTenant(ctx, "acme", map[string]bool{}, queueTenantDrainBudget)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("jobs = %d, want 0: the tenant is at its budget", len(jobs.Items))
	}
}

// The isolated mode's two 500 shapes.
//
// An ack tells GitHub the delivery is done, and GitHub stops
// retrying it - so an ack for a park that FAILED would lose the
// review for good. The lease branch pins its counterpart; these are
// the isolated mode's.
func TestBOOP551_TheIsolatedModes500Shapes(t *testing.T) {
	t.Run("a failed park", func(t *testing.T) {
		ctx := context.Background()
		h := tenantQueueHandler(t, map[int]string{8: queueSHA8})
		seedQueueLease(t, h, "")
		// The tenant's only slot is taken by a run that is already
		// in flight, so the submission is refused.
		if _, err := h.store.UpsertRun(ctx, store.Run{
			ID:       "boop-review-acme-boop-busy",
			Owner:    "acme",
			Repo:     "boop",
			PRNumber: 7,
			TenantID: "acme",
			Facet:    store.ProfileReview,
			Status:   store.StatusRunning,
		}); err != nil {
			t.Fatalf("seed the busy run: %v", err)
		}
		// The park's presence read fails: the park cannot tell
		// whether the head is already queued, so it must not write.
		h.pendingReads = &failingPendingReviewReader{
			inner: h.store, err: errors.New("injected pending-read failure"),
		}

		submitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		w := httptest.NewRecorder()
		accepted, err := h.submitJob(submitCtx, w, queueArgs(8, queueSHA8))
		if err == nil {
			t.Fatal("a failed park must fail the submission, not ack it")
		}
		if accepted {
			t.Error("a failed park must not run user-visible side effects")
		}
		if w.Code != http.StatusInternalServerError {
			t.Errorf("status = %d, want 500 so GitHub retries; body=%s", w.Code, w.Body.String())
		}
	})

	t.Run("an explicit re-review cannot be parked", func(t *testing.T) {
		ctx := context.Background()
		h := tenantQueueHandler(t, map[int]string{8: queueSHA8})
		seedQueueLease(t, h, "")
		if _, err := h.store.UpsertRun(ctx, store.Run{
			ID:       "boop-review-acme-boop-busy",
			Owner:    "acme",
			Repo:     "boop",
			PRNumber: 7,
			TenantID: "acme",
			Facet:    store.ProfileReview,
			Status:   store.StatusRunning,
		}); err != nil {
			t.Fatalf("seed the busy run: %v", err)
		}
		// An explicit re-review names its own run, so it cannot be
		// parked under a pull request key without losing its
		// lineage. The park is a no-op, and the refusal is a 500.
		args := queueArgs(8, queueSHA8)
		args.explicitRerun = true
		args.delivery = "queue-delivery-rerun"

		submitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		w := httptest.NewRecorder()
		accepted, err := h.submitJob(submitCtx, w, args)
		if err == nil {
			t.Fatal("an explicit re-review that cannot be parked must fail, not ack it")
		}
		if accepted {
			t.Error("an explicit re-review that cannot be parked must not run user-visible side effects")
		}
		if w.Code != http.StatusInternalServerError {
			t.Errorf("status = %d, want 500 so GitHub retries; body=%s", w.Code, w.Body.String())
		}
	})
}

// A queued head that cannot be read does not starve the queue behind
// it, and it does not cost the tick either: the drain skips it and
// moves on, within the tenant's budget.
//
// A read that FAILS for a reason that says nothing about the pull
// request - a server error - keeps its row: the review is not lost,
// and a later tick reads it again.
func TestBOOP551_TheTenantDrainSkipsAHeadItCannotRead(t *testing.T) {
	ctx := context.Background()
	// PR 8's read fails with a server error.
	h := tenantQueueHandlerWithServerErrors(t, map[int]string{9: queueSHA9}, map[int]bool{8: true})
	seedQueuedPR(t, h, 8, queueSHA8)
	time.Sleep(time.Millisecond)
	seedQueuedPR(t, h, 9, queueSHA9)

	h.drainQueuedReviewForTenant(ctx, "acme", map[string]bool{}, queueTenantDrainBudget)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1: the unreadable head must not starve the queue", len(jobs.Items))
	}
	if want := queueJobName(9, queueSHA9); jobs.Items[0].Name != want {
		t.Errorf("job = %q, want %q", jobs.Items[0].Name, want)
	}
	// The row survives: the read says nothing about the pull
	// request, so the review is not lost.
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 8); err != nil {
		t.Errorf("the unreadable row must survive for a later tick: %v", err)
	}
}

// A pull request GitHub answers 404 for is GONE: it is no longer
// visible to the installation and can never be reviewed, so its row
// is dropped.
//
// A row that stayed would sit at the front of the queue for ever: the
// walk skips it, but it is re-read every tick, and a growing dead
// prefix spends the tenant's drain budget before the walk reaches the
// live rows behind it.
func TestBOOP551_TheTenantDrainDropsAGonePullRequest(t *testing.T) {
	ctx := context.Background()
	// PR 8 has no head in the fake GitHub, so its read answers 404.
	h := tenantQueueHandler(t, map[int]string{9: queueSHA9})
	seedQueuedPR(t, h, 8, queueSHA8)
	time.Sleep(time.Millisecond)
	seedQueuedPR(t, h, 9, queueSHA9)

	h.drainQueuedReviewForTenant(ctx, "acme", map[string]bool{}, queueTenantDrainBudget)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1: the gone pull request must not starve the queue", len(jobs.Items))
	}
	if want := queueJobName(9, queueSHA9); jobs.Items[0].Name != want {
		t.Errorf("job = %q, want %q", jobs.Items[0].Name, want)
	}
	// The gone pull request's row is dropped: it can never be
	// reviewed, and a dead row spends the tenant's drain budget
	// every tick.
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 8); !errors.Is(err, store.ErrUnknownPendingReview) {
		t.Errorf("the gone pull request's row survived: %v", err)
	}
}

// The drain's skips are capped.
//
// The time budgets bound the walk's CLOCK, not its CALL COUNT: a
// queue of heads that fail fast is walked in full on every tick, and
// every one of those reads spends the installation's rate budget
// against an API that is already refusing it.
func TestBOOP551_TheTenantDrainCapsItsConsecutiveSkips(t *testing.T) {
	ctx := context.Background()
	// Eight queued rows, every pull request's read failing with a
	// server error, so the walk skips every row it reaches.
	const queued = 8
	failing := map[int]bool{}
	for number := 8; number < 8+queued; number++ {
		failing[number] = true
	}
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	h.cfg.RepoMode = RepoModeIsolated
	seedQueueTenant(t, h)
	mgr, rt := queueGHManagerWithServerErrors(t, map[int]string{}, failing)
	h.ghClient = mgr
	for number := 8; number < 8+queued; number++ {
		seedQueuedPR(t, h, number, fmt.Sprintf("%040d", number))
	}

	h.drainQueuedReviewForTenant(ctx, "acme", map[string]bool{}, queueTenantDrainBudget)

	reads := 0
	for _, call := range rt.snapshot() {
		if strings.Contains(call.Path, "/pulls/") {
			reads++
		}
	}
	if reads == 0 {
		t.Fatalf("the drain made no head reads at all")
	}
	if reads > drainMaxConsecutiveSkips {
		t.Errorf("the drain made %d head reads; the cap is %d", reads, drainMaxConsecutiveSkips)
	}
	// The walk stopped before the queue was exhausted: that is the
	// cap doing its work, and it is what a cap of a thousand would
	// fail.
	if reads >= queued {
		t.Errorf("the drain read %d of %d queued rows; the cap did not stop the walk", reads, queued)
	}
}

// A deleted tenant's queued work is dropped.
//
// The rows outlive the tenant - the queue table has no foreign key on
// the tenant - and nothing else revisits them: the drain reads the
// tenant's own row, and that row is what is missing.
func TestBOOP551_TheDrainDropsADeletedTenantsQueue(t *testing.T) {
	ctx := context.Background()
	h := tenantQueueHandler(t, map[int]string{8: queueSHA8})
	// A queued review whose tenant row is gone.
	if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
		TenantID:       "gone",
		Owner:          "gone",
		Repo:           "boop",
		PRNumber:       8,
		HeadSHA:        queueSHA8,
		BaseRef:        "main",
		InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed the queued review: %v", err)
	}

	h.drainQueuedReviewForTenant(ctx, "gone", map[string]bool{}, queueTenantDrainBudget)

	if _, err := h.store.GetPendingReview(ctx, "gone", "boop", 8); !errors.Is(err, store.ErrUnknownPendingReview) {
		t.Errorf("the deleted tenant's queued row survived: %v", err)
	}
}

// A tenant with NO limit still walks its queue.
//
// A row parked under a finite limit stays queued after the column is
// raised to unlimited, and nothing else revisits a queued row whose
// coordinate is gone: the acknowledged review would be never started
// and never cleaned.
func TestBOOP551_TheTenantDrainWalksAnUnlimitedTenantsQueue(t *testing.T) {
	ctx := context.Background()
	h := tenantQueueHandler(t, map[int]string{8: queueSHA8})
	seedQueuedPR(t, h, 8, queueSHA8)
	if _, err := h.store.SetMaxConcurrentReviews(ctx, "acme", store.BudgetUnlimited); err != nil {
		t.Fatalf("SetMaxConcurrentReviews: %v", err)
	}

	h.drainQueuedReviewForTenant(ctx, "acme", map[string]bool{}, queueTenantDrainBudget)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1: an unlimited tenant's queue still has to drain", len(jobs.Items))
	}
}

// seedQueuedPRForRepo parks a review for one of the tenant's
// repositories.
func seedQueuedPRForRepo(t *testing.T, h *Handler, tenantID, repo string, number int, sha string) {
	t.Helper()
	if err := h.store.UpsertPendingReview(context.Background(), store.PendingReview{
		TenantID:       tenantID,
		Owner:          tenantID,
		Repo:           repo,
		PRNumber:       number,
		HeadSHA:        sha,
		BaseRef:        "main",
		InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending review: %v", err)
	}
}

// A parked run whose head moved is closed when the drain starts the
// new head.
//
// The parked submission already had a run row, written when the
// delivery was acknowledged. When the pull request's head moved in
// the meantime, that row belongs to a SHA nothing will ever review.
// In the isolated mode a PENDING row holds the tenant's budget slot,
// so a row left pending holds that slot for ever - the tenant would
// lose a slot to a review that already ran.
// A close that FAILED must leave the queued row behind.
//
// The parked run holds the tenant's budget slot while it is pending,
// and nothing else revisits a queued row whose coordinate is gone.
// So the close comes before the delete: a failed close keeps the row,
// and the next tick tries the close again.
//
// The failure is injected through the close's write seam: a store
// that refuses the cancel.
func TestBOOP551_AFailedCloseKeepsTheQueuedRow(t *testing.T) {
	ctx := context.Background()
	// The pull request's head has moved since the row was parked.
	h := tenantQueueHandler(t, map[int]string{8: queueSHA8New})
	seedQueuedPR(t, h, 8, queueSHA8)
	if _, err := h.store.SetMaxConcurrentReviews(ctx, "acme", 2); err != nil {
		t.Fatalf("SetMaxConcurrentReviews: %v", err)
	}

	parked := queueJobName(8, queueSHA8)
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID:       parked,
		Owner:    "acme",
		Repo:     "boop",
		PRNumber: 8,
		TenantID: "acme",
		Facet:    store.ProfileReview,
		Attempt:  0,
		Status:   store.StatusPending,
	}); err != nil {
		t.Fatalf("seed the parked run: %v", err)
	}
	// The cancel fails. The read and the supersede link still work,
	// so only the one write the close needs is broken.
	h.parkedRunCloserOverride = faultingCloser{Store: h.store, fail: true}

	h.drainQueuedReviewForTenant(ctx, "acme", map[string]bool{}, queueTenantDrainBudget)

	// The queued row survived the failed close.
	pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 8)
	if err != nil {
		t.Fatalf("the queued row was deleted after a failed close: %v", err)
	}
	if pending.HeadSHA != queueSHA8 {
		t.Errorf("the queued row holds %q, want %q", pending.HeadSHA, queueSHA8)
	}
	// The parked run is still pending, which is why the row had to
	// survive: it holds the tenant's budget slot.
	run, err := h.store.GetRun(ctx, parked)
	if err != nil {
		t.Fatalf("GetRun: %v", err)
	}
	if run.Status != store.StatusPending {
		t.Errorf("the parked run is %q, want it left pending", run.Status)
	}
}

// The drain rotates the tenant order.
//
// The sort alone made the starvation deterministic: the tenant at
// the back of the order was the same one every tick, so under load
// it waited for ever. The rotation is what breaks that - every
// tenant is first once.
func TestBOOP551_TheTenantDrainRotatesTheOrder(t *testing.T) {
	h := &Handler{}
	sorted := []string{"alpha", "bravo", "charlie"}

	// The rotation is relative to the order it is given: it is the
	// same cyclic shift every turn, so the tenant at the front is
	// each of the tenants once per turn.
	want := [][]string{
		{"alpha", "bravo", "charlie"},
		{"bravo", "charlie", "alpha"},
		{"charlie", "alpha", "bravo"},
	}
	fronts := map[string]bool{}
	for turn, expected := range want {
		order := h.rotateTenantDrain(sorted)
		fronts[order[0]] = true
		if len(order) != len(expected) {
			t.Fatalf("turn %d: the order has %d tenants, want %d", turn+1, len(order), len(expected))
		}
		for i := range order {
			if order[i] != expected[i] {
				t.Errorf("turn %d: the order is %v, want %v", turn+1, order, expected)
				break
			}
		}
	}
	if len(fronts) != len(sorted) {
		t.Errorf("the tenant at the front was %d of the %d tenants over %d turns", len(fronts), len(sorted), len(want))
	}
}

// The drain shares the tick's budget.
//
// Six tenants at five seconds each is the whole thirty second tick,
// and the tenants after that would run against an expired context.
// The tick's own budget is what makes the loop's cost predictable:
// the drain spends what is left of it and stops.
func TestBOOP551_TheTickDrainBudgetBoundsTheLoop(t *testing.T) {
	now := time.Now()

	// Without a deadline of its own, the tick's budget is the cap.
	deadline := tickDrainDeadline(context.Background(), now)
	if got := deadline.Sub(now); got != queueTickDrainBudget {
		t.Errorf("the tick's drain budget = %v, want %v", got, queueTickDrainBudget)
	}

	// A context deadline that is sooner wins: the drain can never
	// spend the tick the reconciler needs.
	bounded, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	ctxDeadline, ok := bounded.Deadline()
	if !ok {
		t.Fatalf("the bounded context has no deadline")
	}
	if got := tickDrainDeadline(bounded, now); !got.Equal(ctxDeadline) {
		t.Errorf("the drain's deadline %v is not the context's own deadline %v", got, ctxDeadline)
	}

	// A tenant gets its own budget, and never more than what is
	// left of the tick.
	if got := tenantDrainBudget(queueTickDrainBudget + time.Hour); got != queueTenantDrainBudget {
		t.Errorf("a tenant with the whole tick got %v, want the tenant budget %v", got, queueTenantDrainBudget)
	}
	if got := tenantDrainBudget(time.Second); got != time.Second {
		t.Errorf("a tenant with a second left got %v, want the second", got)
	}
}

func TestBOOP551_TheTenantDrainClosesTheSupersededParkedRun(t *testing.T) {
	ctx := context.Background()
	// The pull request's head has moved since the row was parked.
	h := tenantQueueHandler(t, map[int]string{8: queueSHA8New})
	seedQueuedPR(t, h, 8, queueSHA8)
	// The tenant has room for the parked run AND the new one: the
	// parked run holds a slot of its own, so a budget of one would
	// refuse the dispatch and the test would prove nothing.
	if _, err := h.store.SetMaxConcurrentReviews(ctx, "acme", 2); err != nil {
		t.Fatalf("SetMaxConcurrentReviews: %v", err)
	}

	// The parked submission's run row, written when the delivery was
	// acknowledged.
	parked := queueJobName(8, queueSHA8)
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID:       parked,
		Owner:    "acme",
		Repo:     "boop",
		PRNumber: 8,
		TenantID: "acme",
		Facet:    store.ProfileReview,
		Attempt:  0,
		Status:   store.StatusPending,
	}); err != nil {
		t.Fatalf("seed the parked run: %v", err)
	}

	h.drainQueuedReviewForTenant(ctx, "acme", map[string]bool{}, queueTenantDrainBudget)

	run, err := h.store.GetRun(ctx, parked)
	if err != nil {
		t.Fatalf("GetRun: %v", err)
	}
	if run.Status == store.StatusPending {
		t.Errorf("the superseded parked run is still pending: it holds the tenant's budget slot")
	}
	if run.Status != store.StatusCanceled {
		t.Errorf("the superseded parked run is %q, want %q", run.Status, store.StatusCanceled)
	}
}
