package webhook

// BOOP-QUEUE: a Lease-contended submission is parked and dispatched on
// release. The properties worth pinning: the ack is 202 "queued", the
// run row is pending rather than a phantom "running", exactly one queued
// PR starts on a release, and the drain uses GitHub's current head.

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	coordinationv1 "k8s.io/api/coordination/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const (
	queueLeaseName = "boop-acme-acme-boop-lock"
	queueOldSHA    = "aaaaaaa111111111111111111111111111111111"
	queueSHA8      = "bbbbbbb222222222222222222222222222222222"
	queueSHA9      = "ccccccc333333333333333333333333333333333"
	queueSHA8New   = "ddddddd444444444444444444444444444444444"
)

func seedQueueTenant(t *testing.T, h *Handler) {
	t.Helper()
	ctx := context.Background()
	installID := int64(12345)
	if _, err := h.store.UpsertTenant(ctx, store.Tenant{
		ID:                  "acme",
		DisplayName:         "Acme",
		Plan:                store.PlanFree,
		OpenRouterAPIKeyEnc: []byte("test-byok-key"),
		GitHubAppID:         &installID,
		MonthlyReviewLimit:  100,
		StorageQuotaGB:      5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := h.store.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:        "acme",
		Owner:           "acme",
		Name:            "boop",
		PVCName:         "boop-acme-acme-boop",
		LeaseName:       queueLeaseName,
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}
}

func seedQueueLease(t *testing.T, h *Handler, holder string) {
	t.Helper()
	lease := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{Name: queueLeaseName, Namespace: "dev-tools"},
	}
	if holder != "" {
		lease.Spec.HolderIdentity = &holder
	}
	if _, err := h.kube.CoordinationV1().Leases("dev-tools").Create(context.Background(), lease, metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed lease: %v", err)
	}
}

func queueArgs(number int, sha string) submitJobArgs {
	return submitJobArgs{
		delivery:         "queue-delivery",
		owner:            "acme",
		repo:             "boop",
		number:           number,
		headSHA:          sha,
		baseRef:          "main",
		reason:           "pull_request.opened",
		triggeredBy:      "alice",
		installationID:   12345,
		verifiedTenantID: "acme",
	}
}

// queueJobName is the run id of a queued review of PR number on the test
// repository. It calls the receiver's own identity builder, so the test
// names a run exactly the way the receiver does and cannot drift from it.
func queueJobName(number int, sha string) string {
	return store.BuildJobName(reviewIdentity("acme", "acme", "boop", number, sha, 0))
}

func TestBOOPQueue_LeaseContentionAcksQueuedAndKeepsRunPending(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	seedQueueLease(t, h, "boop-acme-boop-another-review")
	args := queueArgs(8, queueSHA8)

	// The Lease is held by another review, so the acquire has to give
	// up before the submission can be parked. The production path
	// bounds that with the webhook's own budget; a test with no
	// deadline waits the five minute backstop, which is long enough
	// to push the package past the test timeout.
	submitCtx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()

	w := httptest.NewRecorder()
	accepted, err := h.submitJob(submitCtx, w, args)
	if err != nil {
		t.Fatalf("submitJob: %v", err)
	}
	if accepted {
		t.Fatal("the queued review must not run user-visible side effects")
	}
	if w.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%s", w.Code, w.Body.String())
	}
	var ack struct {
		Status string `json:"status"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ack); err != nil {
		t.Fatalf("decode ack: %v", err)
	}
	if ack.Status != "queued" {
		t.Errorf("ack status = %q, want queued", ack.Status)
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Fatalf("jobs = %d, want 0", len(jobs.Items))
	}
	run, err := h.store.GetRun(ctx, queueJobName(8, queueSHA8))
	if err != nil {
		t.Fatalf("run row: %v", err)
	}
	if run.Status != store.StatusPending {
		t.Errorf("run status = %q, want pending (no phantom running row)", run.Status)
	}
	pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 8)
	if err != nil {
		t.Fatalf("pending review: %v", err)
	}
	if pending.HeadSHA != queueSHA8 {
		t.Errorf("pending head = %q, want %q", pending.HeadSHA, queueSHA8)
	}
}

// A broken Lease API is not contention. Nothing holds the repo, so no
// terminal Job will ever release the Lease and a parked delivery would
// never drain. The submission has to fail loudly instead.
func TestBOOPQueue_LeaseAPIFailureIsNotQueued(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	seedQueueLease(t, h, "boop-acme-boop-another-review")
	// The Lease API fails. Nothing holds the repo.
	broken := fake.NewSimpleClientset()
	broken.PrependReactor("get", "leases", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewInternalError(errors.New("apiserver is down"))
	})
	h.kube = broken
	args := queueArgs(8, queueSHA8)

	w := httptest.NewRecorder()
	accepted, err := h.submitJob(ctx, w, args)
	if err == nil {
		t.Fatal("a Lease API failure must fail the submission, not park it")
	}
	if accepted {
		t.Error("a Lease API failure must not run user-visible side effects")
	}
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500 so GitHub retries; body=%s", w.Code, w.Body.String())
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 8); err == nil {
		t.Error("nothing may be parked: no terminal Job will release the Lease")
	}
	// The run row was written pending before the lease check. No Job
	// will ever flip it, so it must be closed instead of staying pending.
	run, err := h.store.GetRun(ctx, queueJobName(8, queueSHA8))
	if err != nil {
		t.Fatalf("run row: %v", err)
	}
	if run.Status != store.StatusCanceled {
		t.Errorf("run status = %q, want canceled: a Lease API failure must not leave a pending row forever", run.Status)
	}
}

// A conflict on the claim says the Lease changed, not that someone
// holds it. The Lease may still be free, and a free Lease is not
// contention: a delivery parked against it would wait for a release
// that never comes, because no Job holds it.
//
// The reactor makes the claim conflict once and leaves the Lease free,
// which is exactly the case the sentinel must not claim.
func TestBOOPQueue_AClaimConflictOnAFreeLeaseIsNotQueued(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	seedQueueLease(t, h, "")
	args := queueArgs(8, queueSHA8)

	// The Lease is free. The first claim conflicts, and the Lease is
	// still free when the acquire reads it again.
	client := fake.NewSimpleClientset()
	// Every claim conflicts. The Lease stays free, so the acquire
	// retries until its budget runs out.
	client.PrependReactor("update", "leases", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewConflict(
			coordinationv1.Resource("leases"), queueLeaseName, errors.New("the lease changed"))
	})
	h.kube = client
	if _, err := client.CoordinationV1().Leases("dev-tools").Create(ctx, &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{Name: queueLeaseName, Namespace: "dev-tools"},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed lease: %v", err)
	}

	// The acquire retries until its budget runs out. The bound is the
	// production one: the webhook's own eight seconds, shortened so
	// the test does not wait for it.
	submitCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	w := httptest.NewRecorder()
	accepted, err := h.submitJob(submitCtx, w, args)
	if err == nil {
		t.Fatal("a claim conflict on a free Lease must fail the submission, not park it")
	}
	if accepted {
		t.Error("a claim conflict on a free Lease must not run user-visible side effects")
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 8); err == nil {
		t.Error("nothing may be parked: no holder will release a free Lease")
	}
}

func TestBOOPQueue_AdmittedRunFlipsToRunning(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	seedQueueLease(t, h, "")
	args := queueArgs(8, queueSHA8)

	res, err := h.submitJobCore(ctx, args)
	if err != nil {
		t.Fatalf("submitJobCore: %v", err)
	}
	if res.Outcome != outcomeAccepted {
		t.Fatalf("outcome = %v, want accepted", res.Outcome)
	}
	run, err := h.store.GetRun(ctx, res.JobName)
	if err != nil {
		t.Fatalf("run row: %v", err)
	}
	if run.Status != store.StatusRunning {
		t.Errorf("run status = %q, want running after admission", run.Status)
	}
}

// queueGHManager serves the PR fetches and comment lists the drain
// needs, for every PR in heads, through the real GitHub client stack.
func queueGHManager(t *testing.T, heads map[int]string) *boopgithub.Manager {
	t.Helper()
	mgr, _ := queueGHManagerWithServerErrors(t, heads, nil)
	return mgr
}

// queueGHManagerWithServerErrors adds the pull requests whose read
// FAILS for a reason that is not "the pull request is gone": a server
// error. The drain must keep such a row, because the read says
// nothing about the pull request.
//
// The set is a map so a pull request can be listed without a value;
// only the key presence is read.
func queueGHManagerWithServerErrors(t *testing.T, heads map[int]string, serverErrorPRs map[int]bool) (*boopgithub.Manager, *recordingRoundTripper) {
	t.Helper()
	rt := &recordingRoundTripper{}
	rt.handler = func(req *http.Request) (*http.Response, error) {
		switch {
		case req.URL.Path == "/app":
			return jsonResp(200, `{"slug":"booppr"}`), nil
		case req.URL.Path == "/app/installations/12345/access_tokens":
			return jsonResp(200, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
		case strings.HasPrefix(req.URL.Path, "/repos/acme/") && strings.Contains(req.URL.Path, "/pulls/"):
			// Any repository of the tenant, so a test can park a
			// review in a second repository.
			var number int
			if _, err := fmt.Sscanf(req.URL.Path[strings.LastIndex(req.URL.Path, "/pulls/"):], "/pulls/%d", &number); err != nil {
				return jsonResp(404, `{"message":"not found"}`), nil
			}
			if serverErrorPRs[number] {
				return jsonResp(500, `{"message":"server error"}`), nil
			}
			sha, ok := heads[number]
			if !ok {
				return jsonResp(404, `{"message":"not found"}`), nil
			}
			return jsonResp(200, fmt.Sprintf(
				`{"number":%d,"title":%q,"body":%q,"head":{"sha":%q},"base":{"ref":"main","repo":{"private":false,"default_branch":"main"}},"base_repo":{"default_branch":"main"},"user":{"login":"alice"}}`,
				number, fmt.Sprintf("pull request %d", number), fmt.Sprintf("body of pull request %d", number), sha)), nil
		case strings.HasSuffix(req.URL.Path, "/comments"):
			return jsonResp(200, `[]`), nil
		}
		return jsonResp(404, `{"message":"not found"}`), nil
	}
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa: %v", err)
	}
	endpoints, err := boopgithub.FromBase("http://github.test")
	if err != nil {
		t.Fatalf("endpoints: %v", err)
	}
	mgr := boopgithub.NewManager(boopgithub.AppConfig{
		AppID:      1,
		PrivateKey: priv,
		Endpoints:  endpoints,
		HTTPClient: &http.Client{Transport: rt},
	})
	return mgr, rt
}

func seedQueuedPR(t *testing.T, h *Handler, number int, sha string) {
	t.Helper()
	if err := h.store.UpsertPendingReview(context.Background(), store.PendingReview{
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       number,
		HeadSHA:        sha,
		BaseRef:        "main",
		InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending review: %v", err)
	}
}

func settledQueueJob() *batchv1.Job {
	j := activeReviewJob("acme", "acme", "boop", 7, queueOldSHA)
	j.Status = batchv1.JobStatus{Succeeded: 1}
	return j
}

func TestBOOPQueue_DrainStartsOneOldestPR(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	seedQueueLease(t, h, "")
	h.ghClient = queueGHManager(t, map[int]string{8: queueSHA8, 9: queueSHA9})
	// PR 8 is queued first, so it has the oldest requested_at and must
	// be the one the drain starts.
	seedQueuedPR(t, h, 8, queueSHA8)
	time.Sleep(time.Millisecond)
	seedQueuedPR(t, h, 9, queueSHA9)

	h.drainQueuedReviewForRepo(ctx, settledQueueJob(), "acme", "boop", map[string]bool{})

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want exactly one dispatch", len(jobs.Items))
	}
	want := queueJobName(8, queueSHA8)
	if jobs.Items[0].Name != want {
		t.Errorf("job = %q, want %q (oldest queued PR)", jobs.Items[0].Name, want)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 8); err == nil {
		t.Error("the dispatched row must be cleared")
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 9); err != nil {
		t.Errorf("the next queued PR must survive for the next release: %v", err)
	}
}

func TestBOOPQueue_DrainUsesCurrentHead(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	seedQueueLease(t, h, "")
	h.ghClient = queueGHManager(t, map[int]string{8: queueSHA8New})
	seedQueuedPR(t, h, 8, queueSHA8)

	h.drainQueuedReviewForRepo(ctx, settledQueueJob(), "acme", "boop", map[string]bool{})

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1", len(jobs.Items))
	}
	want := queueJobName(8, queueSHA8New)
	if jobs.Items[0].Name != want {
		t.Errorf("job = %q, want the current head %q", jobs.Items[0].Name, want)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 8); err == nil {
		t.Error("the superseded queued row must be cleared after dispatch")
	}
}

// The drain's deferral set and its lookup must agree on the key. They
// drifted apart once: BOOP-522 made the run id a digest, so the
// reconciler's key became the coordinate while the drain kept looking
// up a Job name. The lookup never matched, and the drain dispatched a
// queued review for a pull request that already had a live review.
//
// This test builds the deferral set the way the reconciler builds it,
// from the Job itself, so the two cannot drift apart again.
func TestBOOPQueue_DrainDefersOnTheReconcilersOwnKey(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	// The Lease is free on purpose. A held Lease would park a wrong
	// dispatch on contention and leave no Job behind, so the test
	// would pass for the wrong reason. With a free Lease a wrong
	// dispatch creates a Job and the assertion below fails.
	seedQueueLease(t, h, "")
	h.ghClient = queueGHManager(t, map[int]string{8: queueSHA8})
	seedQueuedPR(t, h, 8, queueSHA8)

	// The live review for the queued pull request, exactly as the
	// reconciler sees it: the key comes from the Job's own
	// annotations and labels.
	live := activeReviewJob("acme", "acme", "boop", 8, queueSHA8)
	key, ok := reviewPRKey(live)
	if !ok {
		t.Fatal("the live review must name its pull request")
	}
	active := map[string]bool{key: true}

	h.drainQueuedReviewForRepo(ctx, settledQueueJob(), "acme", "boop", active)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Fatalf("jobs = %d, want 0 (the queued PR must wait for the live review)", len(jobs.Items))
	}
}

func TestBOOPQueue_DrainDefersWhenRepoHasALiveReview(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	// A free Lease, so a wrong dispatch creates a Job and the
	// assertion below fails. A held Lease would park the dispatch on
	// contention instead and hide it.
	seedQueueLease(t, h, "")
	h.ghClient = queueGHManager(t, map[int]string{8: queueSHA8})
	seedQueuedPR(t, h, 8, queueSHA8)

	// The reconciler never calls the drain while a Job for the repo
	// is active; pin that precondition directly here. The key is the
	// coordinate the reconciler builds, not a Job name: BOOP-522 made
	// the run id a digest, so the two no longer look alike.
	active := map[string]bool{
		reviewPRCoordinate("acme", "boop", 8): true,
	}
	h.drainQueuedReviewForRepo(ctx, settledQueueJob(), "acme", "boop", active)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Fatalf("jobs = %d, want 0 (the queued PR must wait)", len(jobs.Items))
	}
}

// The parked delivery was acknowledged, so it already has a run row.
// When the pull request moves to a new head before the drain starts
// it, that row names a SHA nothing will ever review. Left alone it
// reads as pending for the tenant's whole retention window.
func TestBOOPQueue_DrainClosesTheParkedRunWhenTheHeadMoved(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	seedQueueLease(t, h, "")
	h.ghClient = queueGHManager(t, map[int]string{8: queueSHA8New})
	seedQueuedPR(t, h, 8, queueSHA8)
	parkedID := queueJobName(8, queueSHA8)
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID:             parkedID,
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       8,
		CommitSHA:      queueSHA8,
		BaseRef:        "main",
		ReviewNumber:   1,
		Reason:         "pull_request.opened",
		InstallationID: 12345,
		TenantID:       "acme",
		Status:         store.StatusPending,
		StartedAt:      time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed parked run: %v", err)
	}

	h.drainQueuedReviewForRepo(ctx, settledQueueJob(), "acme", "boop", map[string]bool{})

	run, err := h.store.GetRun(ctx, parkedID)
	if err != nil {
		t.Fatalf("get parked run: %v", err)
	}
	if run.Status != store.StatusCanceled {
		t.Errorf("parked run status = %q, want canceled: a run for a SHA nothing will review must not stay pending", run.Status)
	}
	want := queueJobName(8, queueSHA8New)
	if run.SupersededByID != want {
		t.Errorf("parked run superseded_by = %q, want %q", run.SupersededByID, want)
	}
}

// The same head on the next drain reviews the same SHA, so the parked
// run is the run that starts. It must not be closed.
func TestBOOPQueue_DrainKeepsTheParkedRunWhenTheHeadHeld(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	seedQueueLease(t, h, "")
	h.ghClient = queueGHManager(t, map[int]string{8: queueSHA8})
	seedQueuedPR(t, h, 8, queueSHA8)
	parkedID := queueJobName(8, queueSHA8)
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID:             parkedID,
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       8,
		CommitSHA:      queueSHA8,
		BaseRef:        "main",
		ReviewNumber:   1,
		Reason:         "pull_request.opened",
		InstallationID: 12345,
		TenantID:       "acme",
		Status:         store.StatusPending,
		StartedAt:      time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed parked run: %v", err)
	}

	h.drainQueuedReviewForRepo(ctx, settledQueueJob(), "acme", "boop", map[string]bool{})

	run, err := h.store.GetRun(ctx, parkedID)
	if err != nil {
		t.Fatalf("get parked run: %v", err)
	}
	if run.Status == store.StatusCanceled {
		t.Error("the parked run is the run that starts; it must not be canceled")
	}
	if run.Status != store.StatusRunning {
		t.Errorf("parked run status = %q, want running: the drain admitted this SHA", run.Status)
	}
	if run.SupersededByID != "" {
		t.Errorf("parked run superseded_by = %q, want empty: nothing replaced it", run.SupersededByID)
	}
}

// The parked run reached a terminal state before the drain dispatched
// the new head (for example, it was admitted and completed before the
// head moved). Closing it now would rewrite a completed run as
// canceled, so the drain must leave it alone.
func TestBOOPQueue_DrainKeepsTheParkedRunWhenTheParkedRunCompleted(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	ctx := context.Background()
	seedQueueTenant(t, h)
	seedQueueLease(t, h, "")
	h.ghClient = queueGHManager(t, map[int]string{8: queueSHA8New})
	seedQueuedPR(t, h, 8, queueSHA8)
	parkedID := queueJobName(8, queueSHA8)
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID:             parkedID,
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       8,
		CommitSHA:      queueSHA8,
		BaseRef:        "main",
		ReviewNumber:   1,
		Reason:         "pull_request.opened",
		InstallationID: 12345,
		TenantID:       "acme",
		Status:         store.StatusSucceeded,
		StartedAt:      time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed parked run: %v", err)
	}

	h.drainQueuedReviewForRepo(ctx, settledQueueJob(), "acme", "boop", map[string]bool{})

	run, err := h.store.GetRun(ctx, parkedID)
	if err != nil {
		t.Fatalf("get parked run: %v", err)
	}
	if run.Status != store.StatusSucceeded {
		t.Errorf("parked run status = %q, want succeeded: the drain must not rewrite a completed run", run.Status)
	}
	if run.SupersededByID != "" {
		t.Errorf("parked run superseded_by = %q, want empty: the completed run was not superseded", run.SupersededByID)
	}
}
