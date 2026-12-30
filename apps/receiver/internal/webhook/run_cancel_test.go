package webhook

// BOOP-143: the cancel endpoint end to end through the same
// middleware composition main.go wires. The happy path deletes
// the Job through the injectable K8s client (fake clientset),
// records the cancel request, and lands the run.cancel audit
// row with the admin sub + reason; the reconciler's transition
// is the store test's job. Terminal runs are 409 with the
// fresh status; the confirm/reason discipline is 400.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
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

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newRunCancelFixture(t *testing.T, objs ...runtime.Object) (*httptest.Server, *store.Store, *fake.Clientset, *Handler) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme", Plan: store.PlanTeam, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-live-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1,
		CommitSHA: "aaaaaaa", Status: store.StatusRunning, StartedAt: now, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed running: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-done-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 2,
		CommitSHA: "bbbbbbb", Status: store.StatusSucceeded, StartedAt: now, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed done: %v", err)
	}

	kube := fake.NewSimpleClientset(objs...)
	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret", TargetNamespace: "dev-tools"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kube:   kube,
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/admin/runs/{id}/cancel", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminCancelRun)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st, kube, wh
}

func TestAdminCancelRun(t *testing.T) {
	srv, st, _, _ := newRunCancelFixture(t)
	pa := adminRunsFixtureToken(t)

	// Anonymous → 401; member → 403.
	code, _ := adminAPIPost(t, srv, "", "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{}`)
	if code != http.StatusUnauthorized {
		t.Errorf("anonymous status = %d, want 401", code)
	}
	code, _ = adminAPIPost(t, srv, memberRunsFixtureToken(t), "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"x"}`)
	if code != http.StatusForbidden {
		t.Errorf("member status = %d, want 403", code)
	}

	// confirm/reason discipline.
	code, _ = adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":false,"reason":"x"}`)
	if code != http.StatusBadRequest {
		t.Errorf("no-confirm status = %d, want 400", code)
	}
	code, _ = adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"  "}`)
	if code != http.StatusBadRequest {
		t.Errorf("no-reason status = %d, want 400", code)
	}

	// Unknown run → 404.
	code, _ = adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-nope-zzzzzzz/cancel", `{"confirm":true,"reason":"x"}`)
	if code != http.StatusNotFound {
		t.Errorf("unknown status = %d, want 404", code)
	}

	// Terminal run → 409 with the current status.
	code, body := adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-done-bbbbbbb/cancel", `{"confirm":true,"reason":"x"}`)
	if code != http.StatusConflict {
		t.Fatalf("terminal status = %d, want 409; body=%s", code, body)
	}
	var conflict struct {
		Reason string `json:"reason"`
		Status string `json:"status"`
	}
	if err := json.Unmarshal([]byte(body), &conflict); err != nil || conflict.Reason != "run_already_terminal" || conflict.Status != "succeeded" {
		t.Errorf("conflict body = %s", body)
	}

	// Happy path → 202, cancel request recorded, audit row
	// landed with the admin sub + reason. Status stays
	// running until the reconciler's tick.
	code, body = adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"runaway repo size"}`)
	if code != http.StatusAccepted {
		t.Fatalf("happy status = %d, want 202; body=%s", code, body)
	}
	// The 202 body carries exactly {run_id, requested_by} —
	// the constant `note` the first draft added is gone (the
	// review flagged it as a value that never changes), and
	// requested_by is snake_case like every neighbor.
	var accepted map[string]string
	if err := json.Unmarshal([]byte(body), &accepted); err != nil {
		t.Fatalf("decode 202: %v", err)
	}
	if len(accepted) != 2 || accepted["run_id"] != "boop-acme-live-aaaaaaa" || accepted["requested_by"] != "github:9090" {
		t.Errorf("202 body = %s, want exactly {run_id, requested_by: github:9090}", body)
	}
	r, err := st.GetRun(context.Background(), "boop-acme-live-aaaaaaa")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if r.Status != store.StatusRunning {
		t.Errorf("status = %q, want running (the reconciler owns the transition)", r.Status)
	}
	events, err := st.ListAuditEvents(context.Background(), 200)
	if err != nil {
		t.Fatalf("list audit: %v", err)
	}
	found := false
	for _, ev := range events {
		if ev.Action == "run.cancel" && ev.Actor == "github:9090" && ev.TargetID == "boop-acme-live-aaaaaaa" {
			var details map[string]any
			if json.Unmarshal([]byte(ev.Details), &details) == nil && details["reason"] == "runaway repo size" {
				found = true
			}
		}
	}
	if !found {
		t.Errorf("run.cancel audit row with the admin sub + reason not found")
	}
}

// TestReconcileRunLifecycleOnce_CancelTransition drives the
// reconciler's store-side half directly: the cancel-requested
// run transitions to `canceled` (never failed — the deleted
// Job's pod is gone and the failure-class backfill must not
// label it a failure), and the un-requested orphan past the
// grace still lands as failed.
func TestReconcileRunLifecycleOnce_CancelTransition(t *testing.T) {
	srv, st, _, _ := newRunCancelFixture(t)
	_ = srv
	ctx := context.Background()
	now := time.Now().UTC()
	old := now.Add(-2 * time.Hour)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-orph-ccccccc", Owner: "acme", Repo: "boop", PRNumber: 3,
		CommitSHA: "ccccccc", Status: store.StatusRunning, StartedAt: old, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed orphan: %v", err)
	}
	if _, err := st.RequestRunCancel(ctx, "boop-acme-live-aaaaaaa", "github:9090"); err != nil {
		t.Fatalf("request cancel: %v", err)
	}

	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret", TargetNamespace: "dev-tools"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kube:   fake.NewSimpleClientset(),
	}
	wh.reconcileRunLifecycleOnce(ctx)

	live, err := st.GetRun(ctx, "boop-acme-live-aaaaaaa")
	if err != nil {
		t.Fatalf("get canceled: %v", err)
	}
	if live.Status != store.StatusCanceled {
		t.Errorf("canceled run status = %q, want canceled", live.Status)
	}
	if live.FailureClass != "" {
		t.Errorf("failure_class = %q, want empty (a cancel is not a failure)", live.FailureClass)
	}
	orph, err := st.GetRun(ctx, "boop-acme-orph-ccccccc")
	if err != nil {
		t.Fatalf("get orphan: %v", err)
	}
	if orph.Status != store.StatusFailed {
		t.Errorf("orphan status = %q, want failed", orph.Status)
	}
}

// #1447: cancelling a running review that holds the repository's Lease
// deletes the Job AND releases the Lease so a subsequent submission
// for the same repository can immediately acquire it.
func TestAdminCancelRun_ReleasesLeaseAndAllowsNextSubmission(t *testing.T) {
	const leaseName = "boop-acme-acme-boop-lock"
	const runID = "boop-acme-live-aaaaaaa"
	holder := runID
	acquiredAt := metav1.NewMicroTime(time.Now().UTC().Add(-2 * time.Minute))

	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      runID,
			Namespace: "dev-tools",
			Labels:    map[string]string{"app": "boop"},
		},
		Status: batchv1.JobStatus{Active: 1},
	}
	lease := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      leaseName,
			Namespace: "dev-tools",
			Labels: map[string]string{
				"app":               "boop",
				"boop.qubit/role":   "tenant-repo-lock",
				"boop.qubit/tenant": "acme",
			},
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &holder,
			AcquireTime:    &acquiredAt,
			RenewTime:      &acquiredAt,
		},
	}

	srv, st, kube, _ := newRunCancelFixture(t, job, lease)
	ctx := context.Background()
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:        "acme",
		Owner:           "acme",
		Name:            "boop",
		LeaseName:       leaseName,
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}

	pa := adminRunsFixtureToken(t)
	code, body := adminAPIPost(t, srv, pa, "/api/admin/runs/"+runID+"/cancel", `{"confirm":true,"reason":"not needed"}`)
	if code != http.StatusAccepted {
		t.Fatalf("cancel status = %d, want 202; body=%s", code, body)
	}

	// Job was deleted.
	if _, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, runID, metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Errorf("canceled Job still exists or unexpected err: %v", err)
	}

	// Lease was freed.
	gotLease, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, leaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if gotLease.Spec.HolderIdentity != nil && *gotLease.Spec.HolderIdentity != "" {
		t.Fatalf("lease holder = %q, want cleared after cancel", *gotLease.Spec.HolderIdentity)
	}

	// A subsequent submission for the same repo can immediately acquire the Lease.
	acquireCtx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	next, err := AcquireLease(acquireCtx, kube, "dev-tools", leaseName, "boop-acme-next-ccccccc")
	if err != nil {
		t.Fatalf("subsequent AcquireLease failed after cancel: %v", err)
	}
	if next.Spec.HolderIdentity == nil || *next.Spec.HolderIdentity != "boop-acme-next-ccccccc" {
		t.Errorf("next holder = %v, want boop-acme-next-ccccccc", next.Spec.HolderIdentity)
	}
}

// #1447: cancelling a run that does NOT hold the repository's Lease
// must preserve the live holder (CAS on holderIdentity).
func TestAdminCancelRun_PreservesForeignLeaseHolder(t *testing.T) {
	const leaseName = "boop-acme-acme-boop-lock"
	const runID = "boop-acme-live-aaaaaaa"
	foreignHolder := "boop-acme-other-running"
	acquiredAt := metav1.NewMicroTime(time.Now().UTC().Add(-2 * time.Minute))

	lease := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      leaseName,
			Namespace: "dev-tools",
			Labels: map[string]string{
				"app":               "boop",
				"boop.qubit/role":   "tenant-repo-lock",
				"boop.qubit/tenant": "acme",
			},
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &foreignHolder,
			AcquireTime:    &acquiredAt,
			RenewTime:      &acquiredAt,
		},
	}

	srv, st, kube, _ := newRunCancelFixture(t, lease)
	ctx := context.Background()
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:        "acme",
		Owner:           "acme",
		Name:            "boop",
		LeaseName:       leaseName,
		OnboardingState: store.OnboardingReady,
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}

	pa := adminRunsFixtureToken(t)
	code, body := adminAPIPost(t, srv, pa, "/api/admin/runs/"+runID+"/cancel", `{"confirm":true,"reason":"cancel stale run"}`)
	if code != http.StatusAccepted {
		t.Fatalf("cancel status = %d, want 202; body=%s", code, body)
	}

	gotLease, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, leaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if gotLease.Spec.HolderIdentity == nil || *gotLease.Spec.HolderIdentity != foreignHolder {
		t.Fatalf("lease holder = %v, want %q preserved (CAS)", gotLease.Spec.HolderIdentity, foreignHolder)
	}
}

// #1602: cancelling a run cancels its durable review workflow so the
// parked workflow stops holding the repository's queue partition. The
// seeded run has no stored workflow_id, so the deterministic
// review:<runID> is the id the cancel addresses.
func TestAdminCancelRun_CancelsReviewWorkflow(t *testing.T) {
	srv, _, _, wh := newRunCancelFixture(t)
	enq := &recordingEnqueuer{}
	wh.SetReviewEnqueuer(enq)

	pa := adminRunsFixtureToken(t)
	code, body := adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"runaway"}`)
	if code != http.StatusAccepted {
		t.Fatalf("cancel status = %d, want 202; body=%s", code, body)
	}
	got := enq.canceledIDs()
	if len(got) != 1 || got[0] != "review:boop-acme-live-aaaaaaa" {
		t.Errorf("canceled workflow ids = %v, want [review:boop-acme-live-aaaaaaa]", got)
	}
}

// #1602: when the run row carries the workflow id the enqueue stored,
// the cancel addresses that id (the same one the completion bridge
// uses) rather than reconstructing review:<runID>.
func TestAdminCancelRun_CancelsStoredWorkflowID(t *testing.T) {
	srv, st, _, wh := newRunCancelFixture(t)
	enq := &recordingEnqueuer{}
	wh.SetReviewEnqueuer(enq)

	const runID = "boop-acme-stored-ddddddd"
	const storedID = "review:boop-acme-stored-ddddddd-attempt2"
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: runID, Owner: "acme", Repo: "boop", PRNumber: 4,
		CommitSHA: "ddddddd", Status: store.StatusRunning, StartedAt: time.Now().UTC(),
		TenantID: "acme", WorkflowID: storedID,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	pa := adminRunsFixtureToken(t)
	code, body := adminAPIPost(t, srv, pa, "/api/admin/runs/"+runID+"/cancel", `{"confirm":true,"reason":"stale"}`)
	if code != http.StatusAccepted {
		t.Fatalf("cancel status = %d, want 202; body=%s", code, body)
	}
	got := enq.canceledIDs()
	if len(got) != 1 || got[0] != storedID {
		t.Errorf("canceled workflow ids = %v, want [%s]", got, storedID)
	}
}

// #1602: with the orchestrator off there is no enqueuer, and a cancel
// still succeeds: the workflow cancel is an addition to the path, not a
// new dependency of it.
func TestAdminCancelRun_SucceedsWithoutWorkflowEnqueuer(t *testing.T) {
	srv, _, _, _ := newRunCancelFixture(t)

	pa := adminRunsFixtureToken(t)
	code, body := adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"no dbos"}`)
	if code != http.StatusAccepted {
		t.Fatalf("cancel status = %d, want 202; body=%s", code, body)
	}
}

// #1602: a failing workflow cancel is best-effort. The run is canceled
// either way, so the response stays 202 rather than turning into a 500,
// and the handler still called the seam with the run's workflow id.
func TestAdminCancelRun_WorkflowCancelFailureIsBestEffort(t *testing.T) {
	srv, _, _, wh := newRunCancelFixture(t)
	enq := &recordingEnqueuer{cancelErr: errors.New("dbos unavailable")}
	wh.SetReviewEnqueuer(enq)

	pa := adminRunsFixtureToken(t)
	code, body := adminAPIPost(t, srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"best effort"}`)
	if code != http.StatusAccepted {
		t.Fatalf("cancel status = %d, want 202 despite the workflow cancel error; body=%s", code, body)
	}
	got := enq.canceledIDs()
	if len(got) != 1 || got[0] != "review:boop-acme-live-aaaaaaa" {
		t.Errorf("canceled workflow ids = %v, want [review:boop-acme-live-aaaaaaa] (the attempt is recorded even on failure)", got)
	}
}

// #1660: a real workflow cancel failure leaves the workflow parked on
// its terminal receive and holding one of the mode's partition slots
// (1 in shared mode, 10 in isolated mode). Draining the next pending
// review then enqueues it behind that zombie receive until the receive
// times out. The handler must skip the Lease release and queue drain
// and report the state, leaving the pending row and Lease untouched.
func TestAdminCancelRun_FailedWorkflowCancelSkipsDrain(t *testing.T) {
	fx := newCancelDrainFixture(t, errors.New("dbos unavailable"))

	pa := adminRunsFixtureToken(t)
	code, body := adminAPIPost(t, fx.srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"dbos down"}`)
	if code != http.StatusAccepted {
		t.Fatalf("cancel status = %d, want 202; body=%s", code, body)
	}
	got := fx.enq.canceledIDs()
	if len(got) != 1 || got[0] != "review:boop-acme-live-aaaaaaa" {
		t.Errorf("canceled workflow ids = %v, want [review:boop-acme-live-aaaaaaa]", got)
	}
	if fx.enq.len() != 0 {
		t.Errorf("drain enqueued %d workflow(s), want 0 when the cancel failed", fx.enq.len())
	}
	ctx := context.Background()
	jobs, err := fx.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("jobs = %d, want 0 (the canceled Job deleted and no queued review dispatched)", len(jobs.Items))
	}
	pending, err := fx.st.GetPendingReview(ctx, "acme", "boop", 8)
	if err != nil || pending.HeadSHA != queueSHA8 {
		t.Errorf("pending review = %#v, err = %v; want the queued PR 8 head %s intact", pending, err, queueSHA8)
	}
	lease, err := fx.kube.CoordinationV1().Leases("dev-tools").Get(ctx, queueLeaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if lease.Spec.HolderIdentity == nil || *lease.Spec.HolderIdentity != "boop-acme-live-aaaaaaa" {
		t.Errorf("lease holder = %v, want boop-acme-live-aaaaaaa preserved (no release behind the live workflow)", lease.Spec.HolderIdentity)
	}
	line := fx.logs.String()
	if !strings.Contains(line, `"msg":"admin cancel workflow: skipped lease release and queue drain"`) ||
		!strings.Contains(line, `"workflow_id":"review:boop-acme-live-aaaaaaa"`) ||
		!strings.Contains(line, `"workflow_cancel_failed":true`) {
		t.Errorf("missing state report in logs: %s", line)
	}
}

// #1660: ErrReviewWorkflowNotFound means no workflow holds a partition
// slot, so the ordinary Lease release and drain still run.
func TestAdminCancelRun_WorkflowNotFoundStillDrains(t *testing.T) {
	fx := newCancelDrainFixture(t, ErrReviewWorkflowNotFound)

	pa := adminRunsFixtureToken(t)
	code, body := adminAPIPost(t, fx.srv, pa, "/api/admin/runs/boop-acme-live-aaaaaaa/cancel", `{"confirm":true,"reason":"already finished"}`)
	if code != http.StatusAccepted {
		t.Fatalf("cancel status = %d, want 202; body=%s", code, body)
	}
	if fx.enq.len() != 1 {
		t.Errorf("drain enqueued %d workflow(s), want 1 for the queued PR", fx.enq.len())
	}
	lease, err := fx.kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), queueLeaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if lease.Spec.HolderIdentity != nil && *lease.Spec.HolderIdentity != "" {
		t.Errorf("lease holder = %q, want cleared", *lease.Spec.HolderIdentity)
	}
	if strings.Contains(fx.logs.String(), "skipped lease release and queue drain") ||
		!strings.Contains(fx.logs.String(), `"workflow_cancel_failed":false`) {
		t.Errorf("unexpected drain-skip report in logs: %s", fx.logs.String())
	}
}

type cancelDrainFixture struct {
	srv  *httptest.Server
	st   *store.Store
	kube *fake.Clientset
	enq  *recordingEnqueuer
	logs *bytes.Buffer
}

func newCancelDrainFixture(t *testing.T, cancelErr error) cancelDrainFixture {
	t.Helper()
	const runID = "boop-acme-live-aaaaaaa"
	holder := runID
	acquiredAt := metav1.NewMicroTime(time.Now().UTC().Add(-2 * time.Minute))
	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      runID,
			Namespace: "dev-tools",
			Labels:    map[string]string{"app": "boop"},
		},
		Status: batchv1.JobStatus{Active: 1},
	}
	lease := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      queueLeaseName,
			Namespace: "dev-tools",
			Labels: map[string]string{
				"app":               "boop",
				"boop.qubit/role":   "tenant-repo-lock",
				"boop.qubit/tenant": "acme",
			},
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &holder,
			AcquireTime:    &acquiredAt,
			RenewTime:      &acquiredAt,
		},
	}
	srv, st, kube, wh := newRunCancelFixture(t, job, lease)
	wh.cfg.OrchestratorDBOS = true
	wh.cfg.JobImage = "ghcr.io/example/boop-runner:dev"
	wh.cfg.WebhookSecret = "test-secret"
	wh.cfg.BotLogin = "booppr[bot]"
	wh.kmsProvider = kms.NewNoop()
	wh.ghClient = queueGHManager(t, map[int]string{8: queueSHA8})
	var logs bytes.Buffer
	wh.logger = slog.New(slog.NewJSONHandler(&logs, nil))
	seedQueueTenant(t, wh)
	seedQueuedPR(t, wh, 8, queueSHA8)
	enq := &recordingEnqueuer{cancelErr: cancelErr}
	wh.SetReviewEnqueuer(enq)
	return cancelDrainFixture{
		srv:  srv,
		st:   st,
		kube: kube,
		enq:  enq,
		logs: &logs,
	}
}
