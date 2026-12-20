package webhook

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	coordinationv1 "k8s.io/api/coordination/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func TestDeriveTerminalState_FailedCondition(t *testing.T) {
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)
	job := &batchv1.Job{}
	job.Status.Failed = 2
	job.Status.CompletionTime = ptrMeta(now)
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:    batchv1.JobFailed,
		Status:  corev1.ConditionTrue,
		Reason:  "BackoffLimitExceeded",
		Message: "Job has reached the specified backoff limit",
	}}

	status, errMsg, endedAt := deriveTerminalState(job)
	if status != store.StatusFailed {
		t.Errorf("status = %q, want failed", status)
	}
	if errMsg != "BackoffLimitExceeded: Job has reached the specified backoff limit" {
		t.Errorf("errMsg = %q", errMsg)
	}
	if endedAt == nil || !endedAt.Equal(now) {
		t.Errorf("endedAt = %v, want %v", endedAt, now)
	}
}

func TestDeriveTerminalState_CompleteCondition(t *testing.T) {
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)
	job := &batchv1.Job{}
	job.Status.Succeeded = 1
	job.Status.CompletionTime = ptrMeta(now)
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	status, errMsg, endedAt := deriveTerminalState(job)
	if status != store.StatusSucceeded {
		t.Errorf("status = %q, want succeeded", status)
	}
	if errMsg != "" {
		t.Errorf("errMsg = %q, want empty", errMsg)
	}
	if endedAt == nil {
		t.Error("endedAt nil")
	}
}

func TestDeriveTerminalState_NoConditionsFallback(t *testing.T) {
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)
	job := &batchv1.Job{}
	job.Status.Failed = 3
	job.Status.CompletionTime = ptrMeta(now)

	status, errMsg, _ := deriveTerminalState(job)
	if status != store.StatusFailed {
		t.Errorf("status = %q, want failed", status)
	}
	if errMsg != "reconciled: 3 failed pods" {
		t.Errorf("errMsg = %q, want fallback", errMsg)
	}
}

func TestDeriveTerminalState_NotTerminal(t *testing.T) {
	job := &batchv1.Job{}
	job.Status.Active = 1
	status, _, _ := deriveTerminalState(job)
	if status != "" {
		t.Errorf("status = %q, want empty", status)
	}
}

func TestReconcileJobsOnce_OrphanedRunBecomesFailed(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	st := openTestStore(t)
	runID := "boop-a-b-1-aaaaaaa"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		StartedAt: now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	job := newJob(runID, "a", "b", 1, "aaaaaaa", time.Hour)
	job.Status.Failed = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:    batchv1.JobFailed,
		Status:  corev1.ConditionTrue,
		Reason:  "BackoffLimitExceeded",
		Message: "exceeded",
	}}

	h := newReconcileTestHandler(t, st, job)
	h.reconcileJobsOnce(ctx)

	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.Status != store.StatusFailed {
		t.Errorf("status = %q, want failed", got.Status)
	}
	if got.Error != "BackoffLimitExceeded: exceeded" {
		t.Errorf("error = %q, want %q", got.Error, "BackoffLimitExceeded: exceeded")
	}
}

func TestReconcileJobsOnce_LeavesRunnerFinalisedRowsAlone(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	st := openTestStore(t)
	runID := "boop-a-b-1-aaaaaaa"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		StartedAt: now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	ended := now.Add(-30 * time.Second)
	dur := int64(90_000)
	if _, err := st.UpdateRunStatus(ctx, runID, store.StatusSucceeded, &ended, &dur, "runner said done"); err != nil {
		t.Fatalf("runner finalise: %v", err)
	}

	job := newJob(runID, "a", "b", 1, "aaaaaaa", time.Hour)
	job.Status.Succeeded = 1
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	h := newReconcileTestHandler(t, st, job)
	h.reconcileJobsOnce(ctx)

	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.Status != store.StatusSucceeded {
		t.Errorf("status = %q, want succeeded (runner-finalised)", got.Status)
	}
	if got.Error != "runner said done" {
		t.Errorf("error overwritten: %q", got.Error)
	}
}

// QUB-135: StartJobReconciler now also calls MarkOrphanedRuns
// on each tick to catch runs whose K8s Job has TTL'd out (or
// was never created). The reconciler loop itself is a
// goroutine and not directly testable here, but the
// MarkOrphanedRuns branch is exercised by the store tests in
// store_test.go; this test pins the integration: a "running"
// row older than the orphan grace (1h, matching the K8s Job
// TTL) with no heartbeat must be marked failed with the
// synthetic orphan reason, even when the K8s Job is gone
// from the namespace.
func TestReconcileJobsOnce_OrphanJobGoneFromNamespace(t *testing.T) {
	ctx := context.Background()

	st := openTestStore(t)
	runID := "boop-a-b-1-aaaaaaa"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		// Older than the orphan grace. The K8s Job that
		// created this row TTL'd out 1h after completion;
		// it is no longer in the namespace. Use real
		// time so the cutoff (now - 1h) lands where
		// MarkOrphanedRuns's `time.Now()` will compare
		// against.
		StartedAt: time.Now().Add(-2 * time.Hour),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	// No K8s Job seeded (the fake clientset has no Jobs).
	// The reconciler's per-Job pass has nothing to do.
	h := newReconcileTestHandler(t, st)

	// The new branch: call MarkOrphanedRuns directly. The
	// reconciler loop now does this on every tick.
	n, err := h.store.MarkOrphanedRuns(ctx, orphanGraceSeconds*time.Second)
	if err != nil {
		t.Fatalf("mark orphaned: %v", err)
	}
	if n != 1 {
		t.Errorf("marked = %d, want 1", n)
	}

	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.Status != store.StatusFailed {
		t.Errorf("status = %q, want failed", got.Status)
	}
	if !strings.Contains(got.Error, "orphaned") {
		t.Errorf("error = %q, want to contain 'orphaned'", got.Error)
	}
}

// QUB-135: a healthy in-flight review (last_heartbeat_at set
// or younger than the grace) must NOT be marked orphaned. A
// slow OpenRouter call can take 5-15 minutes; a review that
// is 30 seconds old and just heartbeated is healthy.
func TestReconcileJobsOnce_YoungOrHeartbeatingRunLeftAlone(t *testing.T) {
	ctx := context.Background()

	st := openTestStore(t)
	runID := "boop-a-b-1-aaaaaaa"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		StartedAt: time.Now().Add(-30 * time.Second),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	h := newReconcileTestHandler(t, st)
	n, err := h.store.MarkOrphanedRuns(ctx, orphanGraceSeconds*time.Second)
	if err != nil {
		t.Fatalf("mark orphaned: %v", err)
	}
	if n != 0 {
		t.Errorf("marked = %d, want 0 (young running row)", n)
	}

	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.Status != store.StatusRunning {
		t.Errorf("status = %q, want running", got.Status)
	}
}

// #1449: resuming a run that sat pending longer than the orphan grace (1h)
// with a live Job must NOT be marked orphaned on the next reconciler tick,
// while a genuine orphan (old running row with no Job and no heartbeat) is
// still marked failed.
func TestReconcileRunLifecycleOnce_ResumedOldPendingRunNotOrphaned(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	kube := fake.NewSimpleClientset()
	h := newSubmitCoreTestHandler(st, kube)

	// Resolve the canonical intent to get its exact run ID.
	resolved, _, err := h.resolveIntentFromDelivery(ctx, submitJobArgs{
		delivery:         "delivery-1449-resume",
		owner:            "acme",
		repo:             "boop",
		number:           1446,
		headSHA:          "9ce58f29f9000000000000000000000000000000",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   67890,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("resolveIntentFromDelivery: %v", err)
	}
	resumedID := resolved.Intent.JobName()

	// Seed the parked/pending row as if it waited on a Lease for >1 hour
	// with no heartbeat.
	oldStart := time.Now().UTC().Add(-2 * time.Hour)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             resumedID,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       1446,
		CommitSHA:      resolved.Intent.HeadSHA,
		BaseRef:        "main",
		ReviewNumber:   1,
		InstallationID: 67890,
		Status:         store.StatusPending,
		StartedAt:      oldStart,
	}); err != nil {
		t.Fatalf("seed old pending run: %v", err)
	}

	// Also seed a genuine orphan (old running run, no Job, no heartbeat).
	orphanID := "boop-acme-boop-999-deadbee"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             orphanID,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       999,
		CommitSHA:      "deadbeef",
		BaseRef:        "main",
		ReviewNumber:   1,
		InstallationID: 67890,
		Status:         store.StatusRunning,
		StartedAt:      oldStart,
	}); err != nil {
		t.Fatalf("seed genuine orphan: %v", err)
	}

	// Resume the parked run: submitIntent creates the live Job and flips
	// the row from pending to running.
	if _, err := h.submitIntent(ctx, resolved); err != nil {
		t.Fatalf("submitIntent: %v", err)
	}
	if _, err := kube.BatchV1().Jobs(h.cfg.TargetNamespace).Get(ctx, resumedID, metav1.GetOptions{}); err != nil {
		t.Fatalf("expected live K8s Job %q: %v", resumedID, err)
	}

	// Next reconciler tick runs BEFORE the runner's first heartbeat.
	h.reconcileRunLifecycleOnce(ctx)

	resumed, err := st.GetRun(ctx, resumedID)
	if err != nil {
		t.Fatalf("get resumed run: %v", err)
	}
	if resumed.Status != store.StatusRunning {
		t.Errorf("resumed run status = %q (error=%q), want running", resumed.Status, resumed.Error)
	}
	if resumed.Error != "" {
		t.Errorf("resumed run error = %q, want empty", resumed.Error)
	}
	if resumed.EndedAt != nil {
		t.Errorf("resumed run ended_at = %v, want nil", resumed.EndedAt)
	}

	// Genuine orphan must still be marked failed.
	orphan, err := st.GetRun(ctx, orphanID)
	if err != nil {
		t.Fatalf("get genuine orphan: %v", err)
	}
	if orphan.Status != store.StatusFailed {
		t.Errorf("genuine orphan status = %q, want failed", orphan.Status)
	}
	if !strings.Contains(orphan.Error, "orphaned") {
		t.Errorf("genuine orphan error = %q, want to contain 'orphaned'", orphan.Error)
	}
}

func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	return storetest.Open(t)
}

func newReconcileTestHandler(t *testing.T, st *store.Store, jobs ...*batchv1.Job) *Handler {
	t.Helper()
	objs := make([]runtime.Object, len(jobs))
	for i, j := range jobs {
		objs[i] = j
	}
	kube := fake.NewSimpleClientset(objs...)
	return &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
		},
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:  st,
		kube:   kube,
	}
}

// CQ-005: the failureClassFromContainerState / mapExitReason
// / mapWaitingReason trio is the K8s -> dashboard taxonomy
// map the exception-dock filter chips depend on. Future
// K8s-side reason strings (a new "Err*" value, a new
// "ImagePullBackOff" variant) will silently fall into the
// "container_<reason>" / "stuck_<reason>" default branches
// without these tests pinning the explicit mapping. Each
// case here is a one-shot regression guard.
func TestFailureClassFromContainerState_Terminated(t *testing.T) {
	cases := []struct {
		name     string
		reason   string
		exitCode int32
		want     string
	}{
		{"oom_killed", "OOMKilled", 137, "oom_killed"},
		{"completed", "Completed", 0, ""},
		{"completed_zero", "", 0, ""},
		{"error_nonzero_no_reason", "", 1, "container_error"},
		{"error_explicit", "Error", 1, "container_error"},
		{"unknown_preserved", "WeirdNewReason", 1, "container_WeirdNewReason"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := failureClassFromContainerState(corev1.ContainerState{
				Terminated: &corev1.ContainerStateTerminated{
					Reason:   c.reason,
					ExitCode: c.exitCode,
				},
			})
			if got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

func TestFailureClassFromContainerState_Waiting(t *testing.T) {
	cases := []struct {
		name   string
		reason string
		want   string
	}{
		{"crash_loop", "CrashLoopBackOff", "crash_loop"},
		{"image_pull_backoff", "ImagePullBackOff", "image_pull"},
		{"err_image_pull", "ErrImagePull", "image_pull"},
		{"config_error", "CreateContainerConfigError", "config_error"},
		{"empty_reason", "", ""},
		{"unknown_preserved", "WeirdNewWait", "stuck_WeirdNewWait"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := failureClassFromContainerState(corev1.ContainerState{
				Waiting: &corev1.ContainerStateWaiting{Reason: c.reason},
			})
			if got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}

func TestFailureClassFromContainerState_Running(t *testing.T) {
	// A running container has no Terminated or Waiting
	// state — failureClassFromContainerState returns ""
	// so the run row stays without a class pill. The
	// reconciler only sets the class on terminal or
	// stuck-waiting states.
	got := failureClassFromContainerState(corev1.ContainerState{
		Running: &corev1.ContainerStateRunning{},
	})
	if got != "" {
		t.Errorf("got %q, want empty", got)
	}
}

// BOOP-16: when a Job lands in a terminal state the
// reconciler releases the BOOP-14 Lease the Job was
// holding. The release uses holderIdentity
// compare-and-set so a stale release from a re-submit
// Job cannot drop the lock out from under a live
// runner pod.
func TestReconcileJobsOnce_ReleasesLeaseForTerminalJob(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	st := openTestStore(t)
	appID := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	// Seed the Lease in the fake clientset, held by the
	// Job we're about to reconcile.
	runID := "boop-alpha-boop-1-aaaaaaa"
	holder := runID
	leaseObj := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &holder,
		},
	}

	// Seed the tenant_repo row so the reconciler's
	// LookupTenantByInstallation + GetTenantRepo chain
	// resolves to the Lease name.
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:  "acme",
		Owner:     "alpha",
		Name:      "boop",
		PVCName:   "boop-acme-alpha-boop",
		LeaseName: "boop-acme-alpha-boop-lock",
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}

	// Seed the run row so GetRun resolves to
	// InstallationID.
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             runID,
		Owner:          "alpha",
		Repo:           "boop",
		PRNumber:       1,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		InstallationID: appID,
		Status:         store.StatusRunning,
		StartedAt:      now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	job := newJob(runID, "alpha", "boop", 1, "aaaaaaa", time.Hour)
	job.Status.Succeeded = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	// Build the Handler against the seeded store +
	// Lease. The Job object is also pre-seeded so
	// reconcileJobsOnce's List picks it up.
	objs := []runtime.Object{leaseObj, job}
	kube := fake.NewSimpleClientset(objs...)
	h := &Handler{
		cfg:    Config{TargetNamespace: "dev-tools"},
		store:  st,
		kube:   kube,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	h.reconcileJobsOnce(ctx)

	// Lease holder is cleared.
	got, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if got.Spec.HolderIdentity != nil {
		t.Errorf("holder = %v, want nil (Lease should be released)", got.Spec.HolderIdentity)
	}
}

// BOOP-16: a stale release (the Lease has been
// re-acquired by a different Job since this one
// terminated) is a logged warning, NOT a Lease
// mutation. The compare-and-set is the load-bearing
// guard.
func TestReconcileJobsOnce_StaleReleaseLeavesLeaseHeld(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	st := openTestStore(t)
	appID := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:  "acme",
		Owner:     "alpha",
		Name:      "boop",
		PVCName:   "boop-acme-alpha-boop",
		LeaseName: "boop-acme-alpha-boop-lock",
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}

	runID := "boop-alpha-boop-1-stale-job"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             runID,
		Owner:          "alpha",
		Repo:           "boop",
		PRNumber:       1,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		InstallationID: appID,
		Status:         store.StatusRunning,
		StartedAt:      now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	// Lease is held by a different Job (a re-submit
	// after the original crashed). The reconciler's
	// release for runID must NOT mutate the Lease.
	currentHolder := "boop-alpha-boop-2-fresher"
	leaseObj := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &currentHolder,
		},
	}

	job := newJob(runID, "alpha", "boop", 1, "aaaaaaa", time.Hour)
	job.Status.Failed = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:    batchv1.JobFailed,
		Status:  corev1.ConditionTrue,
		Reason:  "BackoffLimitExceeded",
		Message: "exceeded",
	}}

	kube := fake.NewSimpleClientset([]runtime.Object{leaseObj, job}...)
	h := &Handler{
		cfg:    Config{TargetNamespace: "dev-tools"},
		store:  st,
		kube:   kube,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	h.reconcileJobsOnce(ctx)

	got, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != currentHolder {
		t.Errorf("holder = %v, want %s (Lease must not be mutated by stale release)", got.Spec.HolderIdentity, currentHolder)
	}
}

// BOOP-16: the reconciler release path is a no-op
// when the tenant_repo row is missing (a repo that was
// offboarded between submit and reconcile). The Lease
// is not in any tenant's namespace by the time the
// reconciler sees it, so a release attempt would fail
// anyway; the helper short-circuits to skip the
// warning log.
func TestReconcileJobsOnce_NoTenantRepoSkipsRelease(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	st := openTestStore(t)
	appID := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	// Note: NO UpsertTenantRepo call. The repo was
	// offboarded before the Job finished.

	runID := "boop-alpha-boop-1-offboarded"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             runID,
		Owner:          "alpha",
		Repo:           "boop",
		PRNumber:       1,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		InstallationID: appID,
		Status:         store.StatusRunning,
		StartedAt:      now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	job := newJob(runID, "alpha", "boop", 1, "aaaaaaa", time.Hour)
	job.Status.Succeeded = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	holder := runID
	leaseObj := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &holder,
		},
	}

	kube := fake.NewSimpleClientset([]runtime.Object{leaseObj, job}...)
	h := &Handler{
		cfg:    Config{TargetNamespace: "dev-tools"},
		store:  st,
		kube:   kube,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	// Must not panic and must not mutate the Lease.
	h.reconcileJobsOnce(ctx)

	got, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != holder {
		t.Errorf("holder = %v, want %s (Lease must remain held when no tenant_repo row exists)", got.Spec.HolderIdentity, holder)
	}
}

func TestBOOP303_ReconcilerDefersPendingDispatchWhileAReviewIsInFlight(t *testing.T) {
	// A terminal Job stays in the namespace for its TTL and is
	// re-processed on every tick. While a newer review for the same PR
	// is in flight, the tick must not submit the pending head: the
	// newer run's own terminal transition owns the dispatch, and
	// without the per-repo Lease the duplicate follow-up would really
	// start.
	runningSHA := "ccccccc666666666666666666666666666666666"
	settling := succeededReviewJob("acme", "boop", 7, coalesceOldSHA)
	h := coalesceHandler(t,
		settling,
		activeReviewJob("acme", "acme", "boop", 7, runningSHA),
	)
	seedCoalesceRun(t, h)
	ctx := context.Background()
	// A cleanly exited pod is what lets the terminal Job settle; the
	// tick-2 assertion below is about the settled Job's own tick.
	if _, err := h.kube.CoreV1().Pods("dev-tools").Create(ctx, completedPod(settling), metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed completed pod: %v", err)
	}

	h.reconcileJobsOnce(ctx)

	if !h.jobSettled(settledJobKey(settling)) {
		t.Fatalf("the terminal Job must settle on the first tick")
	}
	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 2 {
		t.Fatalf("jobs = %d, want 2 (the tick must not dispatch a follow-up)", len(jobs.Items))
	}
	pending, err := h.store.GetPendingReview(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("the deferred pending head must survive the tick: %v", err)
	}
	if pending.HeadSHA != coalesceNewSHA {
		t.Errorf("pending head = %q, want %q", pending.HeadSHA, coalesceNewSHA)
	}

	// BOOP-438: the terminal Job settled after the first tick; the
	// settled Job's tick must still defer while the newer review is
	// in flight — the skip never bypasses the deferral guard.
	h.reconcileJobsOnce(ctx)

	jobs2, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs2.Items) != 2 {
		t.Fatalf("jobs = %d, want still 2 after the settled Job's tick", len(jobs2.Items))
	}
	pending2, err := h.store.GetPendingReview(ctx, "acme", "boop", 7)
	if err != nil {
		t.Fatalf("the settled Job's tick must not dispatch the pending head while a newer review is in flight: %v", err)
	}
	if pending2.HeadSHA != coalesceNewSHA {
		t.Errorf("pending head = %q, want %q", pending2.HeadSHA, coalesceNewSHA)
	}
}

func TestBOOP303_ReconcilerDispatchesWhenNoReviewIsInFlight(t *testing.T) {
	// The backstop: the runner died before its status POST, so the
	// reconciler's tick is the only terminal transition. With no newer
	// review in flight it must still submit the pending head.
	h := coalesceHandler(t, succeededReviewJob("acme", "boop", 7, coalesceOldSHA))
	seedCoalesceRun(t, h)
	ctx := context.Background()

	h.reconcileJobsOnce(ctx)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	want := reviewJobName("acme", "acme", "boop", 7, coalesceNewSHA, 0)
	if len(jobs.Items) != 2 {
		t.Fatalf("jobs = %d, want 2 (the terminal Job + one follow-up)", len(jobs.Items))
	}
	found := false
	for _, j := range jobs.Items {
		if j.Name == want {
			found = true
		}
	}
	if !found {
		t.Errorf("no follow-up Job for %q among %+v", want, jobs.Items)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); err == nil {
		t.Errorf("the dispatched head must clear the row")
	}
}

// A pending follow-up must not wait on a terminal Job's own Lease.
// All terminal releases must run before any dispatch, including one
// triggered by an older (possibly already settled) Job listed first.
func TestReconcileJobsOnce_ReleasesTerminalLeasesBeforePendingDispatch(t *testing.T) {
	for _, tc := range []struct {
		name           string
		olderJob       bool
		olderIsSettled bool
	}{
		{name: "holder only"},
		{name: "older terminal first", olderJob: true},
		{name: "older settled first", olderJob: true, olderIsSettled: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			holder := succeededReviewJob("acme", "boop", 7, coalesceOldSHA)
			jobs := []*batchv1.Job{holder}
			if tc.olderJob {
				older := succeededReviewJob("acme", "boop", 7, "0000000111111111111111111111111111111111")
				jobs = append([]*batchv1.Job{older}, jobs...)
			}
			h := coalesceHandler(t, jobs...)
			run := seedCoalesceRun(t, h)
			leaseName := "boop-acme-acme-boop-lock"
			if _, err := h.store.UpsertTenantRepo(ctx, store.TenantRepo{
				TenantID:        "acme",
				Owner:           "acme",
				Name:            "boop",
				PVCName:         "boop-acme-acme-boop",
				LeaseName:       leaseName,
				OnboardingState: store.OnboardingReady,
			}); err != nil {
				t.Fatalf("seed tenant_repo: %v", err)
			}
			if _, err := h.kube.CoordinationV1().Leases("dev-tools").Create(ctx, &coordinationv1.Lease{
				ObjectMeta: metav1.ObjectMeta{Name: leaseName, Namespace: "dev-tools"},
				Spec:       coordinationv1.LeaseSpec{HolderIdentity: &holder.Name},
			}, metav1.CreateOptions{}); err != nil {
				t.Fatalf("seed lease: %v", err)
			}
			ordered := &batchv1.JobList{}
			for _, job := range jobs {
				ordered.Items = append(ordered.Items, *job)
				if _, err := h.kube.CoreV1().Pods("dev-tools").Create(ctx, completedPod(job), metav1.CreateOptions{}); err != nil {
					t.Fatalf("seed completed pod: %v", err)
				}
				if job.Name != holder.Name {
					olderRun := run
					olderRun.ID = job.Name
					olderRun.CommitSHA = job.Labels["sha"]
					olderRun.Status = store.StatusSucceeded
					if _, err := h.store.UpsertRun(ctx, olderRun); err != nil {
						t.Fatalf("seed older run: %v", err)
					}
					if tc.olderIsSettled {
						h.markJobSettled(settledJobKey(job))
					}
				}
			}
			kube := h.kube.(*fake.Clientset)
			// Do not rely on the fake tracker's List order: the older
			// Job must precede the current holder to expose starvation.
			kube.PrependReactor("list", "jobs", func(ktesting.Action) (bool, runtime.Object, error) {
				return true, ordered.DeepCopy(), nil
			})

			// A held Lease exhausts this budget in the broken ordering,
			// rather than sleeping through the production 30-second tick.
			tickCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			h.reconcileJobsOnce(tickCtx)
			if err := tickCtx.Err(); err != nil {
				t.Errorf("reconcile exhausted its budget waiting on a terminal holder: %v", err)
			}

			released := false
			for _, action := range kube.Actions() {
				if action.GetVerb() == "update" && action.GetResource().Resource == "leases" {
					lease := action.(ktesting.UpdateAction).GetObject().(*coordinationv1.Lease)
					if lease.Spec.HolderIdentity == nil {
						released = true
					}
				}
			}
			if !released {
				t.Error("the terminal Job's Lease was not released")
			}
			followup := reviewJobName("acme", "acme", "boop", 7, coalesceNewSHA, 0)
			if _, err := h.kube.BatchV1().Jobs("dev-tools").Get(ctx, followup, metav1.GetOptions{}); err != nil {
				t.Errorf("the pending head must create follow-up Job %q in the same tick: %v", followup, err)
			}
			lease, err := h.kube.CoordinationV1().Leases("dev-tools").Get(ctx, leaseName, metav1.GetOptions{})
			if err != nil {
				t.Fatalf("get lease: %v", err)
			}
			if lease.Spec.HolderIdentity == nil || *lease.Spec.HolderIdentity != followup {
				t.Errorf("holder = %v, want the follow-up %q", lease.Spec.HolderIdentity, followup)
			}
			if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); !errors.Is(err, store.ErrUnknownPendingReview) {
				t.Errorf("the dispatched head must clear the pending row, got %v", err)
			}
		})
	}
}

func TestReleaseLeaseForJob_RunLookupLogLevel(t *testing.T) {
	for _, tc := range []struct {
		name    string
		cancel  bool
		level   string
		settled bool
	}{
		{name: "pruned run", level: "DEBUG", settled: true},
		{name: "transient lookup failure", cancel: true, level: "WARN"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := coalesceHandler(t)
			var logs bytes.Buffer
			h.logger = slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if tc.cancel {
				cancel()
			}
			job := succeededReviewJob("acme", "boop", 7, coalesceOldSHA)
			if settled := h.releaseLeaseForJob(ctx, job.Name, job); settled != tc.settled {
				t.Errorf("release settled = %v, want %v", settled, tc.settled)
			}
			if !strings.Contains(logs.String(), `"level":"`+tc.level+`"`) {
				t.Errorf("want %s log for the run lookup, got: %s", tc.level, logs.String())
			}
		})
	}
}

// BOOP-438: a terminal Job whose concerns are all closed
// (failure class classified, run status terminal, Lease
// released) settles: the release happens exactly once for
// the Job's lifetime, and the following ticks — the Job
// stays listed until its TTL — neither re-release the
// Lease nor repeat the line.
func TestBOOP438_SettledJobReleasesLeaseExactlyOnce(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	st := openTestStore(t)
	appID := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:  "acme",
		Owner:     "alpha",
		Name:      "boop",
		PVCName:   "boop-acme-alpha-boop",
		LeaseName: "boop-acme-alpha-boop-lock",
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}

	runID := "boop-alpha-boop-1-aaaaaaa"
	holder := runID
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             runID,
		Owner:          "alpha",
		Repo:           "boop",
		PRNumber:       1,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		InstallationID: appID,
		Status:         store.StatusRunning,
		StartedAt:      now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	job := newJob(runID, "alpha", "boop", 1, "aaaaaaa", time.Hour)
	job.Status.Succeeded = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	leaseObj := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &holder,
		},
	}

	var logs bytes.Buffer
	kube := fake.NewSimpleClientset(leaseObj, job, completedPod(job))
	h := &Handler{
		cfg:    Config{TargetNamespace: "dev-tools"},
		store:  st,
		kube:   kube,
		logger: slog.New(slog.NewJSONHandler(&logs, nil)),
	}
	leaseUpdates := func() int {
		n := 0
		for _, a := range kube.Actions() {
			if a.GetResource().Resource == "leases" && a.GetVerb() == "update" {
				n++
			}
		}
		return n
	}
	releasedLines := func() int {
		return strings.Count(logs.String(), `"msg":"released lease"`)
	}

	h.reconcileJobsOnce(ctx)

	got, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if got.Spec.HolderIdentity != nil {
		t.Errorf("holder = %v, want nil after the first tick", got.Spec.HolderIdentity)
	}
	if n := leaseUpdates(); n != 1 {
		t.Errorf("lease updates after tick 1 = %d, want 1", n)
	}
	if n := releasedLines(); n != 1 {
		t.Errorf("released-lease lines after tick 1 = %d, want 1", n)
	}
	if !h.jobSettled(settledJobKey(job)) {
		t.Fatalf("the Job must settle once every concern is closed")
	}

	// The Job stays listed for its TTL (jobTTLSeconds = 3600),
	// so every tick re-walks it until the settle set stops the
	// re-processing. The release must not happen twice and the
	// line must not repeat.
	h.reconcileJobsOnce(ctx)
	h.reconcileJobsOnce(ctx)

	if n := leaseUpdates(); n != 1 {
		t.Errorf("lease updates after ticks 2-3 = %d, want still 1", n)
	}
	if n := releasedLines(); n != 1 {
		t.Errorf("released-lease lines after ticks 2-3 = %d, want still 1", n)
	}
}

// BOOP-438: a no-op release (the Lease is already free —
// e.g. the holder was cleared before a receiver restart)
// must log nothing. "released lease" means a holder was
// actually cleared.
func TestBOOP438_NoOpReleaseLogsNothing(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	st := openTestStore(t)
	appID := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:  "acme",
		Owner:     "alpha",
		Name:      "boop",
		PVCName:   "boop-acme-alpha-boop",
		LeaseName: "boop-acme-alpha-boop-lock",
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}

	runID := "boop-alpha-boop-1-restarted"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             runID,
		Owner:          "alpha",
		Repo:           "boop",
		PRNumber:       1,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		InstallationID: appID,
		Status:         store.StatusRunning,
		StartedAt:      now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	job := newJob(runID, "alpha", "boop", 1, "aaaaaaa", time.Hour)
	job.Status.Succeeded = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	// The Lease exists but is free — the exact state the
	// reconciler sees on a re-processed terminal Job.
	leaseObj := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{},
	}

	var logs bytes.Buffer
	kube := fake.NewSimpleClientset(leaseObj, job, completedPod(job))
	h := &Handler{
		cfg:    Config{TargetNamespace: "dev-tools"},
		store:  st,
		kube:   kube,
		logger: slog.New(slog.NewJSONHandler(&logs, nil)),
	}

	h.reconcileJobsOnce(ctx)
	if !h.jobSettled(settledJobKey(job)) {
		t.Fatalf("the Job must settle once every concern is closed")
	}
	h.reconcileJobsOnce(ctx)

	if strings.Contains(logs.String(), "released lease") {
		t.Errorf("a no-op release must not log 'released lease'; logs:\n%s", logs.String())
	}
	got, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if got.Spec.HolderIdentity != nil {
		t.Errorf("holder = %v, want nil (unchanged)", got.Spec.HolderIdentity)
	}
	for _, a := range kube.Actions() {
		if a.GetResource().Resource == "leases" && a.GetVerb() == "update" {
			t.Errorf("a no-op release must not update the Lease: %v", a)
		}
	}
}

// BOOP-438: the settle skip must not eat the BOOP-303
// dispatch. A pending head that exists when the settled
// Job's tick runs — here recorded after the Job settled,
// the shape of a push that landed during a newer review's
// in-flight window — is still consumed by that tick.
func TestBOOP438_SettledJobStillDispatchesPendingHead(t *testing.T) {
	settling := succeededReviewJob("acme", "boop", 7, coalesceOldSHA)
	h := coalesceHandler(t, settling)
	ctx := context.Background()
	if _, err := h.kube.CoreV1().Pods("dev-tools").Create(ctx, completedPod(settling), metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed completed pod: %v", err)
	}
	seedCoalesceTenant(t, h)
	run := store.Run{
		ID:             reviewJobName("acme", "acme", "boop", 7, coalesceOldSHA, 0),
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		CommitSHA:      coalesceOldSHA,
		BaseRef:        "main",
		ReviewNumber:   1,
		Reason:         "pull_request.opened",
		InstallationID: 12345,
		TenantID:       "acme",
		Status:         store.StatusRunning,
	}
	if _, err := h.store.UpsertRun(ctx, run); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	// Tick 1: nothing pending and no Lease object in the fake —
	// every concern closes and the Job settles.
	h.reconcileJobsOnce(ctx)

	if !h.jobSettled(settledJobKey(settling)) {
		t.Fatalf("the terminal Job must settle before its dispatch tick")
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); err == nil {
		t.Fatalf("tick 1 must not create a pending row")
	}

	// A pending head appears after the Job settled.
	if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       7,
		HeadSHA:        coalesceNewSHA,
		BaseRef:        "main",
		InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending: %v", err)
	}

	// Tick 2: the settled Job's remaining concern — the
	// pending-head dispatch — must still fire.
	h.reconcileJobsOnce(ctx)

	jobs, err := h.kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	want := reviewJobName("acme", "acme", "boop", 7, coalesceNewSHA, 0)
	found := false
	for _, j := range jobs.Items {
		if j.Name == want {
			found = true
		}
	}
	if len(jobs.Items) != 2 || !found {
		t.Errorf("jobs = %d (want the terminal Job + the follow-up %q)", len(jobs.Items), want)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 7); err == nil {
		t.Errorf("the dispatched head must clear the row")
	}
}

// completedPod is the pod a cleanly finished Job leaves behind. The
// reconciler classifies failure_class from its container state, so a
// settle-path test needs one or the concern stays open.
func completedPod(job *batchv1.Job) *corev1.Pod {
	return terminatedPod(job, "Completed", 0)
}

// terminatedPod builds the pod a Job leaves behind for the given exit
// reason, labeled so classifyJobExit's job-name selector finds it.
func terminatedPod(job *batchv1.Job, reason string, exitCode int32) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      job.Name + "-pod",
			Namespace: job.Namespace,
			Labels:    map[string]string{"job-name": job.Name},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				State: corev1.ContainerState{
					Terminated: &corev1.ContainerStateTerminated{
						Reason:   reason,
						ExitCode: exitCode,
					},
				},
			}},
		},
	}
}

// classifyJobExit must distinguish a clean exit (class "", definitive)
// from a pod that is not classifiable yet. Collapsing the two lets a
// terminal Job settle with failure_class never populated.
func TestClassifyJobExit_DefinitiveVsUnclassifiable(t *testing.T) {
	const jobName = "boop-a-b-1-aaaaaaa"
	job := newJob(jobName, "a", "b", 1, "aaaaaaa", time.Hour)

	noStatus := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      jobName + "-no-status",
			Namespace: "dev-tools",
			Labels:    map[string]string{"job-name": jobName},
		},
	}
	running := noStatus.DeepCopy()
	running.Name = jobName + "-running"
	running.Status.ContainerStatuses = []corev1.ContainerStatus{{
		State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}},
	}}
	pulling := noStatus.DeepCopy()
	pulling.Name = jobName + "-pulling"
	pulling.Status.ContainerStatuses = []corev1.ContainerStatus{{
		State: corev1.ContainerState{
			Waiting: &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff"},
		},
	}}
	// The last container in the list is the clean one, so a scan that
	// returns on the first clean exit would hide the failing sibling.
	mixed := noStatus.DeepCopy()
	mixed.Name = jobName + "-mixed"
	mixed.Status.ContainerStatuses = []corev1.ContainerStatus{
		{State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "OOMKilled", ExitCode: 137}}},
		{State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Completed", ExitCode: 0}}},
	}
	// The same shape, but the failure lives in LastTerminationState and
	// the sibling is clean.
	lastTerminationFailure := noStatus.DeepCopy()
	lastTerminationFailure.Name = jobName + "-last-termination-failure"
	lastTerminationFailure.Status.ContainerStatuses = []corev1.ContainerStatus{
		{
			LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "OOMKilled", ExitCode: 137}},
			State:                corev1.ContainerState{Running: &corev1.ContainerStateRunning{}},
		},
		{State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Completed", ExitCode: 0}}},
	}
	// A clean container beside one that has not resolved: the pod is
	// not a clean exit yet.
	unresolvedSibling := noStatus.DeepCopy()
	unresolvedSibling.Name = jobName + "-unresolved-sibling"
	unresolvedSibling.Status.ContainerStatuses = []corev1.ContainerStatus{
		{State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Completed", ExitCode: 0}}},
		{State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}},
	}

	cases := []struct {
		name      string
		pod       *corev1.Pod
		wantClass string
		wantOK    bool
	}{
		{"no pod", nil, "", false},
		{"pod without container status", noStatus, "", false},
		{"running container", running, "", false},
		{"clean exit", terminatedPod(job, "Completed", 0), "", true},
		{"oom killed", terminatedPod(job, "OOMKilled", 137), "oom_killed", true},
		{"image pull backoff", pulling, "image_pull", true},
		{"clean beside a failing sibling", mixed, "oom_killed", true},
		{"failing last termination beside a clean sibling", lastTerminationFailure, "oom_killed", true},
		{"clean beside an unresolved sibling", unresolvedSibling, "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			objs := make([]runtime.Object, 0, 1)
			if c.pod != nil {
				objs = append(objs, c.pod)
			}
			h := &Handler{
				cfg:    Config{TargetNamespace: "dev-tools"},
				kube:   fake.NewSimpleClientset(objs...),
				logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
			}
			class, ok, err := h.classifyJobExit(context.Background(), jobName)
			if err != nil {
				t.Fatalf("classify: %v", err)
			}
			if class != c.wantClass || ok != c.wantOK {
				t.Errorf("classifyJobExit = (%q, %v), want (%q, %v)", class, ok, c.wantClass, c.wantOK)
			}
		})
	}
}

// settledJobKey prefers the UID (object identity) and falls back to the
// name only when the object has none, which is the fake clientset's
// shape. Both key domains stay visible.
func TestSettledJobKey_UIDThenName(t *testing.T) {
	withUID := newJob("boop-a-b-1-uid", "a", "b", 1, "aaaaaaa", time.Hour)
	withUID.UID = "job-uid"
	if got := settledJobKey(withUID); got != "job-uid" {
		t.Errorf("settledJobKey with UID = %q, want job-uid", got)
	}

	noUID := newJob("boop-a-b-1-nouid", "a", "b", 1, "aaaaaaa", time.Hour)
	if got := settledJobKey(noUID); got != noUID.Name {
		t.Errorf("settledJobKey without UID = %q, want %q", got, noUID.Name)
	}
}

// BOOP-438: a terminal Job whose pod is gone past the grace has no
// class left to record, so the concern closes and the Job settles
// instead of re-walking for its whole TTL. Inside the grace the same
// shape stays unsettled
// (TestBOOP438_UnclassifiableJobStaysUnsettledUntilThePodAppears).
func TestBOOP438_PodGonePastGraceClosesTheClassConcern(t *testing.T) {
	ctx := context.Background()
	now := time.Now()

	st := openTestStore(t)
	runID := "boop-a-b-1-podgone"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		StartedAt: now.Add(-10 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	job := newJob(runID, "a", "b", 1, "aaaaaaa", time.Hour)
	job.UID = "uid-pod-gone"
	job.Status.Failed = 1
	job.Status.StartTime = ptrMeta(now.Add(-10 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-terminalPodGoneGrace - time.Minute))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobFailed,
		Status: corev1.ConditionTrue,
		Reason: "BackoffLimitExceeded",
	}}

	h := newReconcileTestHandler(t, st, job)
	// Model the production shape: the Job once had a pod, the pod was
	// reaped, and the Job object lingers for its TTL.
	pod := completedPod(job)
	if _, err := h.kube.CoreV1().Pods("dev-tools").Create(ctx, pod, metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed pod: %v", err)
	}
	if err := h.kube.CoreV1().Pods("dev-tools").Delete(ctx, pod.Name, metav1.DeleteOptions{}); err != nil {
		t.Fatalf("reap pod: %v", err)
	}

	h.reconcileJobsOnce(ctx)

	if !h.jobSettled(settledJobKey(job)) {
		t.Fatalf("a pod-less Job past the grace must settle")
	}
	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.Status != store.StatusFailed {
		t.Errorf("status = %q, want failed", got.Status)
	}
	if got.FailureClass != "" {
		t.Errorf("failure_class = %q, want empty (no pod left to classify)", got.FailureClass)
	}
}

// BOOP-438: the grace is anchored to termination, not to the Job's
// start. A review that ran for 20 minutes and finished 30 seconds ago
// still gets its retry window even though StartTime is far in the past.
func TestBOOP438_GraceIsAnchoredToTerminationNotStart(t *testing.T) {
	ctx := context.Background()
	now := time.Now()

	st := openTestStore(t)
	runID := "boop-a-b-1-long-run"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		StartedAt: now.Add(-20 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	job := newJob(runID, "a", "b", 1, "aaaaaaa", time.Hour)
	job.UID = "uid-long-run"
	job.Status.Failed = 1
	job.Status.StartTime = ptrMeta(now.Add(-20 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobFailed,
		Status: corev1.ConditionTrue,
		Reason: "BackoffLimitExceeded",
	}}

	h := newReconcileTestHandler(t, st, job)

	h.reconcileJobsOnce(ctx)

	if h.jobSettled(settledJobKey(job)) {
		t.Fatalf("a recent termination must keep the grace open even when StartTime is old")
	}
}

// BOOP-438: a pod that is missing at classification time keeps the
// failure-class concern open. The run-status concern still lands; the
// Job settles only once a later tick can classify the exit.
func TestBOOP438_UnclassifiableJobStaysUnsettledUntilThePodAppears(t *testing.T) {
	ctx := context.Background()
	// Real time: the pod-gone grace is measured against the wall clock.
	now := time.Now()

	st := openTestStore(t)
	runID := "boop-a-b-1-aaaaaaa"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		StartedAt: now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	// A class an earlier tick recorded must survive the pod-less tick;
	// asserting "" alone cannot tell "left alone" from "wrote empty".
	if err := st.SetRunFailureClass(ctx, runID, "container_error"); err != nil {
		t.Fatalf("seed failure class: %v", err)
	}

	job := newJob(runID, "a", "b", 1, "aaaaaaa", time.Hour)
	job.UID = "uid-unclassifiable"
	job.Status.Failed = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobFailed,
		Status: corev1.ConditionTrue,
		Reason: "BackoffLimitExceeded",
	}}

	h := newReconcileTestHandler(t, st, job)

	h.reconcileJobsOnce(ctx)

	if h.jobSettled(settledJobKey(job)) {
		t.Fatalf("a terminal Job with no pod must not settle")
	}
	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.Status != store.StatusFailed {
		t.Errorf("status = %q, want failed (the run-status concern is not gated on classification)", got.Status)
	}
	if got.FailureClass != "container_error" {
		t.Errorf("failure_class = %q, want the previously recorded container_error (the pod-less tick must leave the row alone)", got.FailureClass)
	}

	// The pod appears; the retry classifies the exit and settles.
	if _, err := h.kube.CoreV1().Pods("dev-tools").Create(ctx, terminatedPod(job, "OOMKilled", 137), metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed pod: %v", err)
	}
	h.reconcileJobsOnce(ctx)

	got, err = st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.FailureClass != "oom_killed" {
		t.Errorf("failure_class = %q, want oom_killed after the retry", got.FailureClass)
	}
	if !h.jobSettled(settledJobKey(job)) {
		t.Errorf("the classified Job must settle")
	}
}

// BOOP-438: checkJobSlot replaces a failed Job under the same
// deterministic name, so the settled set must key on object identity.
// A name-keyed entry would skip the replacement's terminal
// reconciliation for its whole life.
func TestBOOP438_SettledSetDistinguishesASameNameReplacement(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	st := openTestStore(t)
	runID := "boop-a-b-1-aaaaaaa"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		StartedAt: now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	original := newJob(runID, "a", "b", 1, "aaaaaaa", time.Hour)
	original.UID = "uid-original"
	original.Status.Succeeded = 1
	original.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	original.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	original.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	h := newReconcileTestHandler(t, st, original)
	if _, err := h.kube.CoreV1().Pods("dev-tools").Create(ctx, completedPod(original), metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed completed pod: %v", err)
	}

	h.reconcileJobsOnce(ctx)
	if !h.jobSettled("uid-original") {
		t.Fatalf("the original Job must settle")
	}

	// The replacement claims the same name after the original failed
	// and was deleted.
	if err := h.kube.BatchV1().Jobs("dev-tools").Delete(ctx, runID, metav1.DeleteOptions{}); err != nil {
		t.Fatalf("delete original job: %v", err)
	}
	if err := h.kube.CoreV1().Pods("dev-tools").Delete(ctx, original.Name+"-pod", metav1.DeleteOptions{}); err != nil {
		t.Fatalf("delete original pod: %v", err)
	}

	replacement := newJob(runID, "a", "b", 1, "aaaaaaa", time.Hour)
	replacement.UID = "uid-replacement"
	replacement.Status.Failed = 1
	replacement.Status.StartTime = ptrMeta(now.Add(-time.Minute))
	replacement.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	replacement.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobFailed,
		Status: corev1.ConditionTrue,
		Reason: "BackoffLimitExceeded",
	}}
	if _, err := h.kube.BatchV1().Jobs("dev-tools").Create(ctx, replacement, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create replacement job: %v", err)
	}
	if _, err := h.kube.CoreV1().Pods("dev-tools").Create(ctx, terminatedPod(replacement, "OOMKilled", 137), metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed replacement pod: %v", err)
	}

	h.reconcileJobsOnce(ctx)

	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.FailureClass != "oom_killed" {
		t.Errorf("failure_class = %q, want oom_killed (the replacement Job must be walked)", got.FailureClass)
	}
	if h.jobSettled("uid-original") {
		t.Errorf("the original identity's settled entry must be pruned")
	}
	if !h.jobSettled("uid-replacement") {
		t.Errorf("the replacement must settle on its own identity")
	}
}

// BOOP-438: a transient concern failure must keep the Job unsettled
// and be retried on the next tick. This pins the negative direction of
// the settle gate: the first release attempt fails, the second closes
// the concern and settles.
func TestBOOP438_TransientLeaseFailureKeepsTheJobUnsettledUntilRetry(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	st := openTestStore(t)
	appID := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:  "acme",
		Owner:     "alpha",
		Name:      "boop",
		PVCName:   "boop-acme-alpha-boop",
		LeaseName: "boop-acme-alpha-boop-lock",
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}

	runID := "boop-alpha-boop-1-aaaaaaa"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             runID,
		Owner:          "alpha",
		Repo:           "boop",
		PRNumber:       1,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		InstallationID: appID,
		Status:         store.StatusRunning,
		StartedAt:      now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	job := newJob(runID, "alpha", "boop", 1, "aaaaaaa", time.Hour)
	job.UID = "uid-transient-lease"
	job.Status.Succeeded = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	holder := runID
	leaseObj := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "boop-acme-alpha-boop-lock",
			Namespace: "dev-tools",
		},
		Spec: coordinationv1.LeaseSpec{HolderIdentity: &holder},
	}

	kube := fake.NewSimpleClientset(leaseObj, job, completedPod(job))
	failures := 0
	kube.PrependReactor("update", "leases", func(ktesting.Action) (bool, runtime.Object, error) {
		if failures == 0 {
			failures++
			return true, nil, errors.New("transient lease update failure")
		}
		return false, nil, nil
	})

	h := &Handler{
		cfg:    Config{TargetNamespace: "dev-tools"},
		store:  st,
		kube:   kube,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}

	h.reconcileJobsOnce(ctx)

	if h.jobSettled(settledJobKey(job)) {
		t.Fatalf("a transient release failure must not settle the Job")
	}
	got, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != holder {
		t.Errorf("holder = %v, want %s (the failed update must not clear it)", got.Spec.HolderIdentity, holder)
	}

	h.reconcileJobsOnce(ctx)

	if !h.jobSettled(settledJobKey(job)) {
		t.Errorf("the retry must settle the Job once the release lands")
	}
	got, err = kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if got.Spec.HolderIdentity != nil {
		t.Errorf("holder = %v, want nil after the retry", got.Spec.HolderIdentity)
	}
}

// BOOP-438: the prune drops identities the namespace no longer lists,
// and a failed List must not wipe the settled set.
func TestBOOP438_SettledSetPrunedWhenTheJobLeavesTheNamespace(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 29, 12, 0, 0, 0, time.UTC)

	st := openTestStore(t)
	runID := "boop-a-b-1-aaaaaaa"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		StartedAt: now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	job := newJob(runID, "a", "b", 1, "aaaaaaa", time.Hour)
	job.UID = "uid-prune"
	job.Status.Succeeded = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	kube := fake.NewSimpleClientset(job, completedPod(job))
	h := &Handler{
		cfg:    Config{TargetNamespace: "dev-tools"},
		store:  st,
		kube:   kube,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}

	h.reconcileJobsOnce(ctx)
	if !h.jobSettled("uid-prune") {
		t.Fatalf("the Job must settle before the prune can be exercised")
	}

	// A failed List returns early; the set must survive it.
	listFails := true
	kube.PrependReactor("list", "jobs", func(ktesting.Action) (bool, runtime.Object, error) {
		if listFails {
			return true, nil, errors.New("api unavailable")
		}
		return false, nil, nil
	})
	h.reconcileJobsOnce(ctx)
	if !h.jobSettled("uid-prune") {
		t.Errorf("a failed List must not wipe the settled set")
	}

	// The K8s TTL reaps the Job; the next successful List prunes it.
	listFails = false
	if err := kube.BatchV1().Jobs("dev-tools").Delete(ctx, runID, metav1.DeleteOptions{}); err != nil {
		t.Fatalf("delete job: %v", err)
	}
	h.reconcileJobsOnce(ctx)
	if h.jobSettled("uid-prune") {
		t.Errorf("the prune must drop an identity the namespace no longer lists")
	}
}

// togglableRunStatusStore embeds the real store and can fail either
// write the run-status concern owns, which is otherwise only reachable
// through a live DB error.
type togglableRunStatusStore struct {
	*store.Store
	failUpdate bool
	failMark   bool
}

func (s *togglableRunStatusStore) UpdateRunStatusIfRunning(ctx context.Context, id string, status store.RunStatus, endedAt *time.Time, durationMS *int64, errMsg string) (bool, error) {
	if s.failUpdate {
		return false, errors.New("transient run-row failure")
	}
	return s.Store.UpdateRunStatusIfRunning(ctx, id, status, endedAt, durationMS, errMsg)
}

func (s *togglableRunStatusStore) MarkPRReviewStatusByRun(ctx context.Context, runID string, status store.PRReviewStatus) (int64, error) {
	if s.failMark {
		return 0, errors.New("transient pr mark failure")
	}
	return s.Store.MarkPRReviewStatusByRun(ctx, runID, status)
}

// BOOP-438: a failed tracked-PR mark keeps the Job unsettled and is
// retried. The run-row write still lands on the failing tick, so the
// retry is scoped to the write that actually failed, and the retry
// completes the tracked PR.
func TestBOOP438_FailedPRMarkKeepsTheJobUnsettledUntilRetry(t *testing.T) {
	ctx := context.Background()
	now := time.Now()

	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	runID := "boop-a-b-1-prmark"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		StartedAt: now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if _, err := st.UpsertPR(ctx, store.PR{
		TenantID: "acme",
		Owner:    "a",
		Repo:     "b",
		PRNumber: 1,
		State:    store.PRStateOpen,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	if err := st.MarkPRReviewStatus(ctx, "acme", "a", "b", 1, store.PRReviewInFlight, runID); err != nil {
		t.Fatalf("mark in_flight: %v", err)
	}

	job := newJob(runID, "a", "b", 1, "aaaaaaa", time.Hour)
	job.UID = "uid-prmark"
	job.Status.Succeeded = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	sink := &togglableRunStatusStore{Store: st, failMark: true}
	h := &Handler{
		cfg:                    Config{TargetNamespace: "dev-tools"},
		store:                  st,
		kube:                   fake.NewSimpleClientset(job, completedPod(job)),
		logger:                 slog.New(slog.NewJSONHandler(io.Discard, nil)),
		runStatusStoreOverride: sink,
	}

	h.reconcileJobsOnce(ctx)

	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.Status != store.StatusSucceeded {
		t.Fatalf("status = %q, want succeeded (the run-row write must land on the failing tick)", got.Status)
	}
	pr, err := st.GetPR(ctx, "acme", "a", "b", 1)
	if err != nil {
		t.Fatalf("get pr: %v", err)
	}
	if pr.ReviewStatus != store.PRReviewInFlight {
		t.Fatalf("review_status = %q, want in_flight (the failed mark must not complete the PR)", pr.ReviewStatus)
	}
	if h.jobSettled(settledJobKey(job)) {
		t.Fatalf("a failed tracked-PR mark must not settle the Job")
	}

	sink.failMark = false
	h.reconcileJobsOnce(ctx)

	if !h.jobSettled(settledJobKey(job)) {
		t.Errorf("the retry must settle the Job once the PR mark lands")
	}
	pr, err = st.GetPR(ctx, "acme", "a", "b", 1)
	if err != nil {
		t.Fatalf("get pr after retry: %v", err)
	}
	if pr.ReviewStatus != store.PRReviewReviewed {
		t.Errorf("review_status = %q, want reviewed after the retry", pr.ReviewStatus)
	}
}

// BOOP-438: a failed run-row write skips the Job's remaining concerns
// and keeps it unsettled; the retry lands the terminal status, marks
// the tracked PR reviewed, and settles.
func TestBOOP438_FailedRunRowWriteKeepsTheJobUnsettledUntilRetry(t *testing.T) {
	ctx := context.Background()
	now := time.Now()

	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	runID := "boop-a-b-1-runrow"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  1,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		Status:    store.StatusRunning,
		StartedAt: now.Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if _, err := st.UpsertPR(ctx, store.PR{
		TenantID: "acme",
		Owner:    "a",
		Repo:     "b",
		PRNumber: 1,
		State:    store.PRStateOpen,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	if err := st.MarkPRReviewStatus(ctx, "acme", "a", "b", 1, store.PRReviewInFlight, runID); err != nil {
		t.Fatalf("mark in_flight: %v", err)
	}

	job := newJob(runID, "a", "b", 1, "aaaaaaa", time.Hour)
	job.UID = "uid-runrow"
	job.Status.Succeeded = 1
	job.Status.StartTime = ptrMeta(now.Add(-2 * time.Minute))
	job.Status.CompletionTime = ptrMeta(now.Add(-30 * time.Second))
	job.Status.Conditions = []batchv1.JobCondition{{
		Type:   batchv1.JobComplete,
		Status: corev1.ConditionTrue,
	}}

	sink := &togglableRunStatusStore{Store: st, failUpdate: true}
	h := &Handler{
		cfg:                    Config{TargetNamespace: "dev-tools"},
		store:                  st,
		kube:                   fake.NewSimpleClientset(job, completedPod(job)),
		logger:                 slog.New(slog.NewJSONHandler(io.Discard, nil)),
		runStatusStoreOverride: sink,
	}

	h.reconcileJobsOnce(ctx)

	got, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run: %v", err)
	}
	if got.Status != store.StatusRunning {
		t.Fatalf("status = %q, want running (the run-row write failed)", got.Status)
	}
	pr, err := st.GetPR(ctx, "acme", "a", "b", 1)
	if err != nil {
		t.Fatalf("get pr: %v", err)
	}
	if pr.ReviewStatus != store.PRReviewInFlight {
		t.Fatalf("review_status = %q, want in_flight (a failed run-row write must skip the PR mark)", pr.ReviewStatus)
	}
	if h.jobSettled(settledJobKey(job)) {
		t.Fatalf("a failed run-row write must not settle the Job")
	}

	sink.failUpdate = false
	h.reconcileJobsOnce(ctx)

	got, err = st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("get run after retry: %v", err)
	}
	if got.Status != store.StatusSucceeded {
		t.Errorf("status = %q, want succeeded after the retry", got.Status)
	}
	pr, err = st.GetPR(ctx, "acme", "a", "b", 1)
	if err != nil {
		t.Fatalf("get pr after retry: %v", err)
	}
	if pr.ReviewStatus != store.PRReviewReviewed {
		t.Errorf("review_status = %q, want reviewed after the retry", pr.ReviewStatus)
	}
	if !h.jobSettled(settledJobKey(job)) {
		t.Errorf("the retry must settle the Job once the run-row write lands")
	}
}

// seedProvisioningRow writes a tenant_repo row mid-onboarding. since is
// the age the reconciler compares against onboardingGrace.
func seedProvisioningRow(t *testing.T, st *store.Store, since time.Time) {
	t.Helper()
	ctx := context.Background()
	installationID := int64(67890)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &installationID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	stamp := since
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{
		TenantID:          "acme",
		Owner:             "alpha",
		Name:              "boop",
		PVCName:           "boop-acme-alpha-boop",
		LeaseName:         "boop-acme-alpha-boop-lock",
		OnboardingState:   store.OnboardingProvisioning,
		ProvisioningSince: &stamp,
	}); err != nil {
		t.Fatalf("seed tenant_repo: %v", err)
	}
}

// initJobForReconcile is the init Job the receiver would have created,
// at the state K8s leaves it in.
func initJobForReconcile(failed bool) *batchv1.Job {
	// CreationTimestamp is load-bearing now: the reconciler only trusts
	// a terminal Job that was created with the attempt it is judging.
	// The fake tracker sets none, so the real API server's behaviour has
	// to be modelled here.
	job := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{
		Name:              "boop-init-acme-alpha-boop",
		Namespace:         "dev-tools",
		CreationTimestamp: metav1.Time{Time: time.Now()},
	}}
	if failed {
		job.Status.Failed = 1
		job.Status.Conditions = []batchv1.JobCondition{{
			Type:    batchv1.JobFailed,
			Status:  corev1.ConditionTrue,
			Reason:  "DeadlineExceeded",
			Message: "Job was active longer than specified deadline",
		}}
	}
	return job
}

// A failed init Job is the end of the attempt: the clone never finished,
// so the completion callback never landed. The row has to say so — the
// Job itself is deleted an hour later, and "provisioning" reads as
// in-progress forever.
func TestReconcileOnboardingsOnce_MarksFailedOnTerminalJob(t *testing.T) {
	st := storetest.Open(t)
	seedProvisioningRow(t, st, time.Now().Add(-time.Minute))
	h := newReconcileTestHandler(t, st, initJobForReconcile(true))

	h.reconcileOnboardingsOnce(context.Background())

	got, err := st.GetTenantRepo(context.Background(), "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo: %v", err)
	}
	if got.OnboardingState != store.OnboardingFailed {
		t.Errorf("state = %q, want failed", got.OnboardingState)
	}
	if got.ProvisioningSince != nil {
		t.Errorf("provisioning_since = %v, want nil after failed", got.ProvisioningSince)
	}
}

// A provisioning row whose init Job is gone is wedged. The Job is
// removed by TTLSecondsAfterFinished an hour after it finishes, so its
// absence is only evidence once the attempt is older than the grace.
func TestReconcileOnboardingsOnce_MarksFailedWhenJobGone(t *testing.T) {
	st := storetest.Open(t)
	seedProvisioningRow(t, st, time.Now().Add(-time.Hour))
	h := newReconcileTestHandler(t, st)

	h.reconcileOnboardingsOnce(context.Background())

	got, err := st.GetTenantRepo(context.Background(), "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo: %v", err)
	}
	if got.OnboardingState != store.OnboardingFailed {
		t.Errorf("state = %q, want failed", got.OnboardingState)
	}
}

// Inside the grace the Job may simply not have been created yet — a slow
// API call or a receiver crash between the row write and the submit.
// Guessing failure there would flap a healthy onboarding.
func TestReconcileOnboardingsOnce_LeavesYoungRowAlone(t *testing.T) {
	st := storetest.Open(t)
	seedProvisioningRow(t, st, time.Now())
	h := newReconcileTestHandler(t, st)

	h.reconcileOnboardingsOnce(context.Background())

	got, err := st.GetTenantRepo(context.Background(), "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo: %v", err)
	}
	if got.OnboardingState != store.OnboardingProvisioning {
		t.Errorf("state = %q, want provisioning", got.OnboardingState)
	}
}

// A running init Job is an onboarding in progress, however old the row
// is: a heavy LFS clone is exactly the case the 30-minute deadline
// exists for.
func TestReconcileOnboardingsOnce_LeavesRunningJobAlone(t *testing.T) {
	st := storetest.Open(t)
	seedProvisioningRow(t, st, time.Now().Add(-time.Hour))
	h := newReconcileTestHandler(t, st, initJobForReconcile(false))

	h.reconcileOnboardingsOnce(context.Background())

	got, err := st.GetTenantRepo(context.Background(), "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo: %v", err)
	}
	if got.OnboardingState != store.OnboardingProvisioning {
		t.Errorf("state = %q, want provisioning", got.OnboardingState)
	}
}

// The completion callback can land between the List that produced the
// snapshot and the mark. A row that reached "ready" must keep it: the
// verdict was reached from a snapshot that no longer describes the row.
func TestReconcileOneOnboarding_DoesNotFailAReadyRow(t *testing.T) {
	st := storetest.Open(t)
	seedProvisioningRow(t, st, time.Now().Add(-time.Hour))
	ctx := context.Background()
	stale, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("read snapshot: %v", err)
	}
	if err := st.MarkOnboardingState(ctx, "acme", "alpha", "boop", store.OnboardingReady); err != nil {
		t.Fatalf("simulate the callback: %v", err)
	}

	h := newReconcileTestHandler(t, st, initJobForReconcile(true))
	h.reconcileOneOnboarding(ctx, stale)

	got, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo: %v", err)
	}
	if got.OnboardingState != store.OnboardingReady {
		t.Errorf("state = %q, want ready kept", got.OnboardingState)
	}
}

// A resync restamps the clock and replaces the Job. The stale
// snapshot's age must not fail that fresh attempt from the gap between
// the old Job's delete and the new one's create.
func TestReconcileOneOnboarding_DoesNotFailAFreshResync(t *testing.T) {
	st := storetest.Open(t)
	seedProvisioningRow(t, st, time.Now().Add(-time.Hour))
	ctx := context.Background()
	stale, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("read snapshot: %v", err)
	}
	// OnboardTenantRepo's write: provisioning again, clock restamped.
	resync := store.TenantRepo{
		TenantID:        "acme",
		Owner:           "alpha",
		Name:            "boop",
		PVCName:         "boop-acme-alpha-boop",
		LeaseName:       "boop-acme-alpha-boop-lock",
		OnboardingState: store.OnboardingProvisioning,
	}
	if _, err := st.UpsertTenantRepo(ctx, resync); err != nil {
		t.Fatalf("simulate the resync: %v", err)
	}

	// No Job in the namespace: the delete/create gap.
	h := newReconcileTestHandler(t, st)
	h.reconcileOneOnboarding(ctx, stale)

	got, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo: %v", err)
	}
	if got.OnboardingState != store.OnboardingProvisioning {
		t.Errorf("state = %q, want provisioning kept", got.OnboardingState)
	}
	if got.ProvisioningSince == nil {
		t.Error("provisioning_since cleared on a row that was never failed")
	}
}

// A resync restamps the row clock and only then replaces the old
// terminal Job. A tick landing in that gap must not attribute the
// previous attempt's failure to the attempt that just started: the row
// would read "failed" until the new clone finishes, which is the exact
// misreport this reconciler exists to avoid.
//
// The restamp goes through MarkOnboardingState, because that is how a
// re-entered attempt gets its clock; seeding the clock directly would
// skip the path that produces the window. The leftover Job sits one
// clear step outside onboardingClockSkew — a real leftover is minutes
// to hours old, so the boundary that matters here is "older than the
// tolerance", not "old in absolute terms".
func TestReconcileOneOnboarding_IgnoresLeftoverTerminalJob(t *testing.T) {
	st := storetest.Open(t)
	staleClock := time.Now().Add(-time.Hour)
	seedProvisioningRow(t, st, staleClock)
	ctx := context.Background()
	if err := st.MarkOnboardingState(ctx, "acme", "alpha", "boop", store.OnboardingProvisioning); err != nil {
		t.Fatalf("restamp the attempt: %v", err)
	}
	row, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("read snapshot: %v", err)
	}
	if row.ProvisioningSince == nil || !row.ProvisioningSince.After(staleClock) {
		t.Fatalf("restamp did not move the clock: seeded %v, row %v", staleClock, row.ProvisioningSince)
	}

	leftover := initJobForReconcile(true)
	leftover.CreationTimestamp = metav1.Time{Time: row.ProvisioningSince.Add(-2 * time.Minute)}
	h := newReconcileTestHandler(t, st, leftover)

	h.reconcileOneOnboarding(ctx, row)

	got, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo: %v", err)
	}
	if got.OnboardingState != store.OnboardingProvisioning {
		t.Errorf("state = %q, want provisioning kept; the leftover Job judged a fresh attempt", got.OnboardingState)
	}
}

// The tolerance is a boundary, not a direction, so the fixtures sit on
// it rather than near it: exactly at attempt - skew is accepted, a
// millisecond newer is accepted, a millisecond older is a leftover.
// A `<` versus `<=` slip ships green without the first, and a tolerance
// widened past a real leftover's age ships green without the last.
func TestReconcileOneOnboarding_TrustsJobCreatedWithTheAttempt(t *testing.T) {
	st := storetest.Open(t)
	// A half-second offset puts the Job strictly before the clock. The
	// guard must absorb it; an exact comparison rejects this Job.
	seedProvisioningRow(t, st, time.Now().Truncate(time.Second).Add(500*time.Millisecond))
	ctx := context.Background()
	row, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("read snapshot: %v", err)
	}
	if row.ProvisioningSince == nil || row.ProvisioningSince.Nanosecond() == 0 {
		t.Fatalf("seed clock has no sub-second part: %v", row.ProvisioningSince)
	}

	current := initJobForReconcile(true)
	current.CreationTimestamp = metav1.Time{Time: row.ProvisioningSince.Truncate(time.Second)}
	h := newReconcileTestHandler(t, st, current)

	h.reconcileOneOnboarding(ctx, row)

	got, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo: %v", err)
	}
	if got.OnboardingState != store.OnboardingFailed {
		t.Errorf("state = %q, want failed; a same-second current-attempt Job was read as a leftover", got.OnboardingState)
	}
}

// onboardingClockSkew exists because creationTimestamp and
// provisioning_since come from different clocks. A Job recorded a second
// before the attempt's clock is a skewed current-attempt Job, not a
// leftover, and skipping it would delay a real failure until the Job
// aged into the not-found branch.
func TestReconcileOneOnboarding_TrustsJobUnderClockSkew(t *testing.T) {
	st := storetest.Open(t)
	seedProvisioningRow(t, st, time.Now().Add(-time.Hour))
	ctx := context.Background()
	row, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("read snapshot: %v", err)
	}
	if row.ProvisioningSince == nil {
		t.Fatal("seed produced no clock")
	}

	skewed := initJobForReconcile(true)
	skewed.CreationTimestamp = metav1.Time{Time: row.ProvisioningSince.Add(-time.Second)}
	h := newReconcileTestHandler(t, st, skewed)

	h.reconcileOneOnboarding(ctx, row)

	got, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get tenant_repo: %v", err)
	}
	if got.OnboardingState != store.OnboardingFailed {
		t.Errorf("state = %q, want failed; a one-second clock lag was treated as a leftover", got.OnboardingState)
	}
}

// The two accept-side fixtures cover the same-second and skew shapes;
// this one holds the tolerance's own edge, where a Job one millisecond
// older stops being this attempt's.
func TestReconcileOneOnboarding_ToleranceBoundary(t *testing.T) {
	st := storetest.Open(t)
	seedProvisioningRow(t, st, time.Now().Add(-time.Hour))
	ctx := context.Background()

	cases := []struct {
		name     string
		offset   time.Duration
		wantFail bool
	}{
		{name: "exactly at the boundary is accepted", offset: 0, wantFail: true},
		{name: "a millisecond newer is accepted", offset: time.Millisecond, wantFail: true},
		{name: "a millisecond older is a leftover", offset: -time.Millisecond, wantFail: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// A fresh attempt per case: MarkOnboardingState restarts the
			// clock, which is also what keeps each case's CAS snapshot
			// current against the row.
			if err := st.MarkOnboardingState(ctx, "acme", "alpha", "boop", store.OnboardingProvisioning); err != nil {
				t.Fatalf("restamp the attempt: %v", err)
			}
			row, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
			if err != nil {
				t.Fatalf("read snapshot: %v", err)
			}
			if row.ProvisioningSince == nil {
				t.Fatal("restamp produced no clock")
			}

			job := initJobForReconcile(true)
			job.CreationTimestamp = metav1.Time{Time: row.ProvisioningSince.Add(-onboardingClockSkew).Add(tc.offset)}
			h := newReconcileTestHandler(t, st, job)
			h.reconcileOneOnboarding(ctx, row)

			got, err := st.GetTenantRepo(ctx, "acme", "alpha", "boop")
			if err != nil {
				t.Fatalf("get tenant_repo: %v", err)
			}
			want := store.OnboardingFailed
			if !tc.wantFail {
				want = store.OnboardingProvisioning
			}
			if got.OnboardingState != want {
				t.Errorf("state = %q, want %q", got.OnboardingState, want)
			}
		})
	}
}

// #1447: reconcileJobsOnce sweeps Boop tenant-repo Leases whose holder
// Job no longer exists in the namespace past orphanedLeaseGrace, while
// preserving Leases held by running Jobs, freshly-acquiring Leases
// inside the grace window, unrelated Leases, and concurrent new holders
// (CAS on holderIdentity).
func TestReconcileJobsOnce_OrphanedLeaseSweep(t *testing.T) {
	boopLeaseLabels := map[string]string{
		tenantRepoLeaseAppLabelKey:  tenantRepoLeaseAppLabelValue,
		tenantRepoLeaseRoleLabelKey: tenantRepoLeaseRoleLabelVal,
		"boop.qubit/tenant":         "acme",
	}
	oldTime := metav1.NewMicroTime(time.Now().UTC().Add(-2 * time.Minute))
	freshTime := metav1.NewMicroTime(time.Now().UTC().Add(-10 * time.Second))

	t.Run("releases orphaned lease when holder job is absent", func(t *testing.T) {
		holder := "boop-acme-gone-1111111"
		lease := &coordinationv1.Lease{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "boop-acme-alpha-boop-lock",
				Namespace: "dev-tools",
				Labels:    boopLeaseLabels,
			},
			Spec: coordinationv1.LeaseSpec{
				HolderIdentity: &holder,
				AcquireTime:    &oldTime,
				RenewTime:      &oldTime,
			},
		}
		kube := fake.NewSimpleClientset(lease)
		h := &Handler{
			cfg:    Config{TargetNamespace: "dev-tools"},
			kube:   kube,
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		}

		h.reconcileJobsOnce(context.Background())

		got, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), lease.Name, metav1.GetOptions{})
		if err != nil {
			t.Fatalf("get lease: %v", err)
		}
		if got.Spec.HolderIdentity != nil && *got.Spec.HolderIdentity != "" {
			t.Fatalf("orphaned lease holder = %q, want cleared", *got.Spec.HolderIdentity)
		}

		// Subsequent submission can immediately acquire the freed Lease.
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		next, err := AcquireLease(ctx, kube, "dev-tools", lease.Name, "boop-acme-next-9999999")
		if err != nil {
			t.Fatalf("AcquireLease after orphan reap failed: %v", err)
		}
		if next.Spec.HolderIdentity == nil || *next.Spec.HolderIdentity != "boop-acme-next-9999999" {
			t.Errorf("next holder = %v, want boop-acme-next-9999999", next.Spec.HolderIdentity)
		}
	})

	t.Run("preserves lease when holder job is still running", func(t *testing.T) {
		holder := "boop-acme-live-2222222"
		lease := &coordinationv1.Lease{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "boop-acme-alpha-boop-lock",
				Namespace: "dev-tools",
				Labels:    boopLeaseLabels,
			},
			Spec: coordinationv1.LeaseSpec{
				HolderIdentity: &holder,
				AcquireTime:    &oldTime,
				RenewTime:      &oldTime,
			},
		}
		runningJob := &batchv1.Job{
			ObjectMeta: metav1.ObjectMeta{
				Name:      holder,
				Namespace: "dev-tools",
				Labels:    map[string]string{"app": "boop"},
			},
			Status: batchv1.JobStatus{Active: 1},
		}
		kube := fake.NewSimpleClientset(lease, runningJob)
		h := &Handler{
			cfg:    Config{TargetNamespace: "dev-tools"},
			kube:   kube,
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		}

		h.reconcileJobsOnce(context.Background())

		got, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), lease.Name, metav1.GetOptions{})
		if err != nil {
			t.Fatalf("get lease: %v", err)
		}
		if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != holder {
			t.Fatalf("running job lease holder = %v, want %q preserved", got.Spec.HolderIdentity, holder)
		}
	})

	t.Run("preserves freshly acquired lease inside grace window", func(t *testing.T) {
		holder := "boop-acme-starting-3333333"
		lease := &coordinationv1.Lease{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "boop-acme-alpha-boop-lock",
				Namespace: "dev-tools",
				Labels:    boopLeaseLabels,
			},
			Spec: coordinationv1.LeaseSpec{
				HolderIdentity: &holder,
				AcquireTime:    &freshTime,
				RenewTime:      &freshTime,
			},
		}
		kube := fake.NewSimpleClientset(lease)
		h := &Handler{
			cfg:    Config{TargetNamespace: "dev-tools"},
			kube:   kube,
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		}

		h.reconcileJobsOnce(context.Background())

		got, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), lease.Name, metav1.GetOptions{})
		if err != nil {
			t.Fatalf("get lease: %v", err)
		}
		if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != holder {
			t.Fatalf("fresh lease holder = %v, want %q preserved during startup grace", got.Spec.HolderIdentity, holder)
		}
	})

	t.Run("ignores non-boop leases in the namespace", func(t *testing.T) {
		holder := "external-controller-leader"
		lease := &coordinationv1.Lease{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "some-other-controller-lock",
				Namespace: "dev-tools",
			},
			Spec: coordinationv1.LeaseSpec{
				HolderIdentity: &holder,
				AcquireTime:    &oldTime,
				RenewTime:      &oldTime,
			},
		}
		kube := fake.NewSimpleClientset(lease)
		h := &Handler{
			cfg:    Config{TargetNamespace: "dev-tools"},
			kube:   kube,
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		}

		h.reconcileJobsOnce(context.Background())

		got, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), lease.Name, metav1.GetOptions{})
		if err != nil {
			t.Fatalf("get lease: %v", err)
		}
		if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != holder {
			t.Fatalf("non-boop lease holder = %v, want %q untouched", got.Spec.HolderIdentity, holder)
		}
	})

	t.Run("preserves concurrent new holder via CAS", func(t *testing.T) {
		staleHolder := "boop-acme-gone-4444444"
		newHolder := "boop-acme-live-5555555"
		lease := &coordinationv1.Lease{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "boop-acme-alpha-boop-lock",
				Namespace: "dev-tools",
				Labels:    boopLeaseLabels,
			},
			Spec: coordinationv1.LeaseSpec{
				HolderIdentity: &staleHolder,
				AcquireTime:    &oldTime,
				RenewTime:      &oldTime,
			},
		}
		kube := fake.NewSimpleClientset(lease)
		swapped := false
		kube.PrependReactor("get", "leases", func(action ktesting.Action) (bool, runtime.Object, error) {
			if swapped {
				return false, nil, nil
			}
			swapped = true
			// Simulate a new Job acquiring the Lease between List and ReleaseLease's Get.
			updated := lease.DeepCopy()
			h := newHolder
			updated.Spec.HolderIdentity = &h
			updated.Spec.AcquireTime = &freshTime
			updated.Spec.RenewTime = &freshTime
			if err := kube.Tracker().Update(action.GetResource(), updated, action.GetNamespace()); err != nil {
				return true, nil, err
			}
			return false, nil, nil
		})
		h := &Handler{
			cfg:    Config{TargetNamespace: "dev-tools"},
			kube:   kube,
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		}

		h.reconcileJobsOnce(context.Background())

		got, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), lease.Name, metav1.GetOptions{})
		if err != nil {
			t.Fatalf("get lease: %v", err)
		}
		if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != newHolder {
			t.Fatalf("concurrent lease holder = %v, want %q preserved by CAS", got.Spec.HolderIdentity, newHolder)
		}
	})

	t.Run("preserves lease when unlabeled holder job still exists", func(t *testing.T) {
		holder := "boop-acme-unlabeled-6666666"
		lease := &coordinationv1.Lease{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "boop-acme-alpha-boop-lock",
				Namespace: "dev-tools",
				Labels:    boopLeaseLabels,
			},
			Spec: coordinationv1.LeaseSpec{
				HolderIdentity: &holder,
				AcquireTime:    &oldTime,
				RenewTime:      &oldTime,
			},
		}
		// Job exists in the namespace without the `app=boop` label, so
		// the filtered Jobs().List omits it; the unfiltered Get must
		// still find it and preserve the Lease.
		unlabeledJob := &batchv1.Job{
			ObjectMeta: metav1.ObjectMeta{
				Name:      holder,
				Namespace: "dev-tools",
			},
			Status: batchv1.JobStatus{Active: 1},
		}
		kube := fake.NewSimpleClientset(lease, unlabeledJob)
		h := &Handler{
			cfg:    Config{TargetNamespace: "dev-tools"},
			kube:   kube,
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		}

		h.reconcileJobsOnce(context.Background())

		got, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), lease.Name, metav1.GetOptions{})
		if err != nil {
			t.Fatalf("get lease: %v", err)
		}
		if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != holder {
			t.Fatalf("unlabeled job lease holder = %v, want %q preserved", got.Spec.HolderIdentity, holder)
		}
	})

	t.Run("preserves lease when holder job lookup fails", func(t *testing.T) {
		holder := "boop-acme-apierr-7777777"
		lease := &coordinationv1.Lease{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "boop-acme-alpha-boop-lock",
				Namespace: "dev-tools",
				Labels:    boopLeaseLabels,
			},
			Spec: coordinationv1.LeaseSpec{
				HolderIdentity: &holder,
				AcquireTime:    &oldTime,
				RenewTime:      &oldTime,
			},
		}
		kube := fake.NewSimpleClientset(lease)
		kube.PrependReactor("get", "jobs", func(action ktesting.Action) (bool, runtime.Object, error) {
			return true, nil, errors.New("apiserver timeout")
		})
		h := &Handler{
			cfg:    Config{TargetNamespace: "dev-tools"},
			kube:   kube,
			logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		}

		h.reconcileJobsOnce(context.Background())

		got, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), lease.Name, metav1.GetOptions{})
		if err != nil {
			t.Fatalf("get lease: %v", err)
		}
		if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != holder {
			t.Fatalf("lease holder after get error = %v, want %q preserved (fail closed)", got.Spec.HolderIdentity, holder)
		}
	})
}

// #1447: orphanedLeaseGrace must strictly exceed both webhookTimeout
// (the window between AcquireLease and createJob) and
// reconcileTickTimeout so a tick never races a Job being created.
func TestOrphanedLeaseGraceInvariant(t *testing.T) {
	if orphanedLeaseGrace <= webhookTimeout {
		t.Errorf("orphanedLeaseGrace (%s) must exceed webhookTimeout (%s)", orphanedLeaseGrace, webhookTimeout)
	}
	if orphanedLeaseGrace <= reconcileTickTimeout {
		t.Errorf("orphanedLeaseGrace (%s) must exceed reconcileTickTimeout (%s)", orphanedLeaseGrace, reconcileTickTimeout)
	}
}

// #1447: when reconcileJobsOnce reaps an orphaned Lease for a
// repository with a parked review in pr_pending_reviews, it drains the
// queue and starts the queued PR's Job in the same tick.
func TestReconcileJobsOnce_OrphanedLeaseDrainsQueuedReview(t *testing.T) {
	h := newTestHandlerWithStoreAndKube(t)
	h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
	h.ghClient = queueGHManager(t, map[int]string{8: queueSHA8})
	ctx := context.Background()
	seedQueueTenant(t, h)

	holder := "boop-acme-gone-1111111"
	oldTime := metav1.NewMicroTime(time.Now().UTC().Add(-2 * time.Minute))
	lease := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      queueLeaseName,
			Namespace: "dev-tools",
			Labels: map[string]string{
				tenantRepoLeaseAppLabelKey:  tenantRepoLeaseAppLabelValue,
				tenantRepoLeaseRoleLabelKey: tenantRepoLeaseRoleLabelVal,
				"boop.qubit/tenant":         "acme",
			},
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &holder,
			AcquireTime:    &oldTime,
			RenewTime:      &oldTime,
		},
	}
	if _, err := h.kube.CoordinationV1().Leases("dev-tools").Create(ctx, lease, metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed orphaned lease: %v", err)
	}
	if err := h.store.UpsertPendingReview(ctx, store.PendingReview{
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       8,
		HeadSHA:        queueSHA8,
		BaseRef:        "main",
		InstallationID: 12345,
	}); err != nil {
		t.Fatalf("seed pending review: %v", err)
	}

	h.reconcileJobsOnce(ctx)

	wantJob := queueJobName(8, queueSHA8)
	if _, err := h.kube.BatchV1().Jobs("dev-tools").Get(ctx, wantJob, metav1.GetOptions{}); err != nil {
		t.Fatalf("queued review Job %q not created after orphaned Lease reap: %v", wantJob, err)
	}
	gotLease, err := h.kube.CoordinationV1().Leases("dev-tools").Get(ctx, queueLeaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease: %v", err)
	}
	if gotLease.Spec.HolderIdentity == nil || *gotLease.Spec.HolderIdentity != wantJob {
		t.Errorf("lease holder = %v, want %q", gotLease.Spec.HolderIdentity, wantJob)
	}
	if _, err := h.store.GetPendingReview(ctx, "acme", "boop", 8); !errors.Is(err, store.ErrUnknownPendingReview) {
		t.Errorf("pending review after drain = %v, want ErrUnknownPendingReview", err)
	}
}
