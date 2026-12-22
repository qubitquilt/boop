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
	"k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// TestBOOP528_ReleaseLeaseIdempotentAndStaleReleaseNoDB verifies the
// holder-identity CAS contract and orphan-Lease reaping under
// BOOP_ORCHESTRATOR_DBOS=1 without requiring Postgres.
func TestBOOP528_ReleaseLeaseIdempotentAndStaleReleaseNoDB(t *testing.T) {
	ctx := context.Background()
	const ns = "dev-tools"
	const leaseName = "boop-acme-alpha-boop-lock"
	holder1 := "boop-review-acme-boop-0001038a"
	holder2 := "boop-review-acme-boop-0001038b"
	oldTime := metav1.NewMicroTime(time.Now().UTC().Add(-2 * time.Minute))

	lease := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{
			Name:      leaseName,
			Namespace: ns,
			Labels: map[string]string{
				tenantRepoLeaseAppLabelKey:  tenantRepoLeaseAppLabelValue,
				tenantRepoLeaseRoleLabelKey: tenantRepoLeaseRoleLabelVal,
				"boop.qubit/tenant":         "acme",
			},
		},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: &holder1,
			AcquireTime:    &oldTime,
			RenewTime:      &oldTime,
		},
	}

	kube := fake.NewSimpleClientset(lease)

	// First release clears the holder and reports released=true.
	released, err := ReleaseLease(ctx, kube, ns, leaseName, holder1)
	if err != nil {
		t.Fatalf("first ReleaseLease: %v", err)
	}
	if !released {
		t.Fatalf("first ReleaseLease released = false, want true")
	}

	// Second release on an already-free Lease is a quiet no-op.
	released, err = ReleaseLease(ctx, kube, ns, leaseName, holder1)
	if err != nil {
		t.Fatalf("second ReleaseLease on free lease: %v", err)
	}
	if released {
		t.Fatalf("second ReleaseLease released = true, want false")
	}

	// Acquire by holder2, then attempt a stale release by holder1:
	// must return errLeaseStaleRelease without mutating the Lease.
	if _, err := AcquireLease(ctx, kube, ns, leaseName, holder2); err != nil {
		t.Fatalf("AcquireLease holder2: %v", err)
	}
	released, err = ReleaseLease(ctx, kube, ns, leaseName, holder1)
	if !errors.Is(err, errLeaseStaleRelease) {
		t.Fatalf("stale ReleaseLease err = %v, want errLeaseStaleRelease", err)
	}
	if released {
		t.Fatalf("stale ReleaseLease released = true, want false")
	}
	got, err := kube.CoordinationV1().Leases(ns).Get(ctx, leaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease after stale release: %v", err)
	}
	if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != holder2 {
		t.Fatalf("lease holder = %v, want %q", got.Spec.HolderIdentity, holder2)
	}

	// Backdate holder2's Lease past orphanedLeaseGrace with no Job in
	// the namespace: reapOrphanedLeases still reaps it under
	// OrchestratorDBOS=true, and returns no repos to drain.
	got.Spec.AcquireTime = &oldTime
	got.Spec.RenewTime = &oldTime
	if _, err := kube.CoordinationV1().Leases(ns).Update(ctx, got, metav1.UpdateOptions{}); err != nil {
		t.Fatalf("backdate lease: %v", err)
	}
	h := &Handler{
		cfg: Config{
			TargetNamespace:  ns,
			OrchestratorDBOS: true,
		},
		kube:   kube,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	freed := h.reapOrphanedLeases(ctx, map[string]bool{})
	if len(freed) != 0 {
		t.Errorf("freed repos under OrchestratorDBOS=true = %v, want empty (no queue drain)", freed)
	}
	got, err = kube.CoordinationV1().Leases(ns).Get(ctx, leaseName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease after reap: %v", err)
	}
	if got.Spec.HolderIdentity != nil {
		t.Errorf("lease holder after orphan reap = %q, want nil", *got.Spec.HolderIdentity)
	}
}

// TestBOOP528_ReconcileJobsOnceCreatesNoJobsWhenOrchestratorDBOSEnabled
// verifies that with BOOP_ORCHESTRATOR_DBOS=1, reconcileJobsOnce creates
// no K8s Jobs across all three legacy drain paths (pending-head dispatch,
// orphaned-Lease repo drain, and isolated-mode tenant drain), while still
// backfilling failure_class, releasing terminal Leases, and reaping
// orphaned Leases.
func TestBOOP528_ReconcileJobsOnceCreatesNoJobsWhenOrchestratorDBOSEnabled(t *testing.T) {
	modes := []string{RepoModeShared, RepoModeIsolated}
	for _, mode := range modes {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			now := time.Now().UTC()

			h := newTestHandlerWithStoreAndKube(t)
			h.cfg.OrchestratorDBOS = true
			h.cfg.RepoMode = mode
			h.cfg.JobImage = "ghcr.io/qubitquilt/boop-runner:dev"
			const sha7 = "7777777777777777777777777777777777777777"
			h.ghClient = queueGHManager(t, map[int]string{
				7: sha7,
				8: queueSHA8,
			})
			seedQueueTenant(t, h)

			// Seed a second repo for the orphaned-Lease path so both
			// terminal-Job lease release and orphan-Lease reaping are
			// exercised in the same tick.
			const orphanLeaseName = "boop-acme-acme-other-lock"
			if _, err := h.store.UpsertTenantRepo(ctx, store.TenantRepo{
				TenantID:  "acme",
				Owner:     "acme",
				Name:      "other",
				PVCName:   "boop-acme-acme-other",
				LeaseName: orphanLeaseName,
			}); err != nil {
				t.Fatalf("seed second tenant_repo: %v", err)
			}

			// 1. Terminal Job (OOMKilled) holding queueLeaseName with a
			//    pending coalesced review on the same PR (#7) and another
			//    queued PR (#8) on the same repo.
			termRunID := "boop-review-acme-boop-0001038t"
			if _, err := h.store.UpsertRun(ctx, store.Run{
				ID:             termRunID,
				TenantID:       "acme",
				Owner:          "acme",
				Repo:           "boop",
				PRNumber:       7,
				CommitSHA:      "1111111111111111111111111111111111111111",
				BaseRef:        "main",
				InstallationID: 12345,
				Status:         store.StatusRunning,
				WorkflowID:     "wf-boop528-term",
				StartedAt:      now.Add(-5 * time.Minute),
			}); err != nil {
				t.Fatalf("seed terminal run: %v", err)
			}

			termJob := newJob(termRunID, "acme", "boop", 7, "1111111", time.Hour)
			termJob.Status.Failed = 1
			termJob.Status.StartTime = ptrMeta(now.Add(-5 * time.Minute))
			termJob.Status.CompletionTime = ptrMeta(now.Add(-1 * time.Minute))
			termJob.Status.Conditions = []batchv1.JobCondition{{
				Type:   batchv1.JobFailed,
				Status: corev1.ConditionTrue,
				Reason: "BackoffLimitExceeded",
			}}
			oomPod := &corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Name:      termRunID + "-pod",
					Namespace: "dev-tools",
					Labels:    map[string]string{"job-name": termRunID},
				},
				Status: corev1.PodStatus{
					StartTime: ptrMeta(now.Add(-5 * time.Minute)),
					ContainerStatuses: []corev1.ContainerStatus{{
						Name: "runner",
						State: corev1.ContainerState{
							Terminated: &corev1.ContainerStateTerminated{
								Reason:   "OOMKilled",
								ExitCode: 137,
							},
						},
					}},
				},
			}
			termHolder := termRunID
			termLease := &coordinationv1.Lease{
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
					HolderIdentity: &termHolder,
				},
			}

			// 2. Orphaned Lease (holder Job absent, past orphanedLeaseGrace)
			//    with a queued review for acme/other.
			orphanHolder := "boop-review-acme-other-gone001"
			oldTime := metav1.NewMicroTime(now.Add(-2 * time.Minute))
			orphanLease := &coordinationv1.Lease{
				ObjectMeta: metav1.ObjectMeta{
					Name:      orphanLeaseName,
					Namespace: "dev-tools",
					Labels: map[string]string{
						tenantRepoLeaseAppLabelKey:  tenantRepoLeaseAppLabelValue,
						tenantRepoLeaseRoleLabelKey: tenantRepoLeaseRoleLabelVal,
						"boop.qubit/tenant":         "acme",
					},
				},
				Spec: coordinationv1.LeaseSpec{
					HolderIdentity: &orphanHolder,
					AcquireTime:    &oldTime,
					RenewTime:      &oldTime,
				},
			}

			if _, err := h.kube.BatchV1().Jobs("dev-tools").Create(ctx, termJob, metav1.CreateOptions{}); err != nil {
				t.Fatalf("create terminal job: %v", err)
			}
			if _, err := h.kube.CoreV1().Pods("dev-tools").Create(ctx, oomPod, metav1.CreateOptions{}); err != nil {
				t.Fatalf("create oom pod: %v", err)
			}
			if _, err := h.kube.CoordinationV1().Leases("dev-tools").Create(ctx, termLease, metav1.CreateOptions{}); err != nil {
				t.Fatalf("create term lease: %v", err)
			}
			if _, err := h.kube.CoordinationV1().Leases("dev-tools").Create(ctx, orphanLease, metav1.CreateOptions{}); err != nil {
				t.Fatalf("create orphan lease: %v", err)
			}

			// Seed pending reviews for PR #7 (coalesced head), PR #8 (repo queue),
			// and acme/other PR #9 (orphaned-Lease repo + isolated tenant drain).
			for _, pr := range []store.PendingReview{
				{
					TenantID:       "acme",
					Owner:          "acme",
					Repo:           "boop",
					PRNumber:       7,
					HeadSHA:        sha7,
					BaseRef:        "main",
					InstallationID: 12345,
				},
				{
					TenantID:       "acme",
					Owner:          "acme",
					Repo:           "boop",
					PRNumber:       8,
					HeadSHA:        queueSHA8,
					BaseRef:        "main",
					InstallationID: 12345,
				},
				{
					TenantID:       "acme",
					Owner:          "acme",
					Repo:           "other",
					PRNumber:       9,
					HeadSHA:        queueSHA8,
					BaseRef:        "main",
					InstallationID: 12345,
				},
			} {
				if err := h.store.UpsertPendingReview(ctx, pr); err != nil {
					t.Fatalf("seed pending review %s/%s#%d: %v", pr.Owner, pr.Repo, pr.PRNumber, err)
				}
			}

			// Clear setup actions so we inspect only actions from reconcileJobsOnce.
			fakeKube := h.kube.(*fake.Clientset)
			fakeKube.ClearActions()

			h.reconcileJobsOnce(ctx)

			// Assert: ZERO K8s Jobs were created.
			for _, a := range fakeKube.Actions() {
				if a.GetResource().Resource == "jobs" && a.GetVerb() == "create" {
					t.Errorf("reconcileJobsOnce created a K8s Job under OrchestratorDBOS=true: %#v", a)
				}
			}

			// Assert: failure_class was still backfilled.
			gotRun, err := h.store.GetRun(ctx, termRunID)
			if err != nil {
				t.Fatalf("get terminal run: %v", err)
			}
			if gotRun.FailureClass != "oom_killed" {
				t.Errorf("failure_class = %q, want %q", gotRun.FailureClass, "oom_killed")
			}

			// Assert: terminal Job's Lease was released.
			gotTermLease, err := h.kube.CoordinationV1().Leases("dev-tools").Get(ctx, queueLeaseName, metav1.GetOptions{})
			if err != nil {
				t.Fatalf("get term lease: %v", err)
			}
			if gotTermLease.Spec.HolderIdentity != nil {
				t.Errorf("term lease holder = %q, want nil", *gotTermLease.Spec.HolderIdentity)
			}

			// Assert: orphaned Lease was reaped.
			gotOrphanLease, err := h.kube.CoordinationV1().Leases("dev-tools").Get(ctx, orphanLeaseName, metav1.GetOptions{})
			if err != nil {
				t.Fatalf("get orphan lease: %v", err)
			}
			if gotOrphanLease.Spec.HolderIdentity != nil {
				t.Errorf("orphan lease holder = %q, want nil", *gotOrphanLease.Spec.HolderIdentity)
			}

			// Assert: pending reviews were not cleared/dispatched by the reconciler.
			for _, tc := range []struct {
				repo string
				pr   int
			}{
				{"boop", 7},
				{"boop", 8},
				{"other", 9},
			} {
				if _, err := h.store.GetPendingReview(ctx, "acme", tc.repo, tc.pr); err != nil {
					t.Errorf("pending review acme/%s#%d should remain intact under OrchestratorDBOS=true: %v", tc.repo, tc.pr, err)
				}
			}
		})
	}
}

// TestBOOP528_ReconcileRunLifecycleOnceSkipsMarkOrphanedWhenOrchestratorDBOSEnabled
// verifies that reconcileRunLifecycleOnce does not mark running workflow-owned
// runs as orphaned when BOOP_ORCHESTRATOR_DBOS=1, while still processing
// operator cancel requests and preserving legacy behavior when the flag is off.
func TestBOOP528_ReconcileRunLifecycleOnceSkipsMarkOrphanedWhenOrchestratorDBOSEnabled(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")

	oldStart := time.Now().UTC().Add(-2 * time.Hour)
	const wfRunID = "boop-review-acme-boop-0001038w"
	const cancelRunID = "boop-review-acme-boop-0001038c"

	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             wfRunID,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       101,
		CommitSHA:      "1111111111111111111111111111111111111111",
		BaseRef:        "main",
		InstallationID: 12345,
		Status:         store.StatusRunning,
		WorkflowID:     "wf-boop528-running",
		StartedAt:      oldStart,
	}); err != nil {
		t.Fatalf("seed workflow run: %v", err)
	}

	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             cancelRunID,
		TenantID:       "acme",
		Owner:          "acme",
		Repo:           "boop",
		PRNumber:       102,
		CommitSHA:      "2222222222222222222222222222222222222222",
		BaseRef:        "main",
		InstallationID: 12345,
		Status:         store.StatusRunning,
		WorkflowID:     "wf-boop528-cancel",
		StartedAt:      oldStart,
	}); err != nil {
		t.Fatalf("seed cancel run: %v", err)
	}
	if _, err := st.RequestRunCancel(ctx, cancelRunID, "operator"); err != nil {
		t.Fatalf("request cancel: %v", err)
	}

	h := &Handler{
		cfg:    Config{OrchestratorDBOS: true},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	h.reconcileRunLifecycleOnce(ctx)

	// Workflow-owned running run must NOT be marked orphaned.
	gotWF, err := st.GetRun(ctx, wfRunID)
	if err != nil {
		t.Fatalf("get workflow run: %v", err)
	}
	if gotWF.Status != store.StatusRunning {
		t.Errorf("workflow run status = %q, want %q (reconciler must not mark orphans under OrchestratorDBOS=true)", gotWF.Status, store.StatusRunning)
	}

	// Cancel-requested run must still transition to canceled.
	gotCancel, err := st.GetRun(ctx, cancelRunID)
	if err != nil {
		t.Fatalf("get cancel run: %v", err)
	}
	if gotCancel.Status != store.StatusCanceled {
		t.Errorf("cancel run status = %q, want %q", gotCancel.Status, store.StatusCanceled)
	}

	// With the flag off (legacy mode), MarkOrphanedRuns still catches
	// the stale running run.
	h.cfg.OrchestratorDBOS = false
	h.reconcileRunLifecycleOnce(ctx)

	gotLegacy, err := st.GetRun(ctx, wfRunID)
	if err != nil {
		t.Fatalf("get workflow run after legacy reconcile: %v", err)
	}
	if gotLegacy.Status != store.StatusFailed {
		t.Errorf("legacy mode run status = %q, want %q", gotLegacy.Status, store.StatusFailed)
	}
}

// TestBOOP528_TerminalJobReleasesLeaseOnceAndSecondReleaseIsLoggedStale
// verifies under BOOP_ORCHESTRATOR_DBOS=1 that:
//  1. A terminal Job releases its Lease exactly once across repeated ticks.
//  2. A subsequent release attempt after another Job acquires the Lease is
//     logged as a stale release (closing the concern without erroring or
//     mutating the Lease).
func TestBOOP528_TerminalJobReleasesLeaseOnceAndSecondReleaseIsLoggedStale(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()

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

	runID := "boop-review-acme-boop-0001038l"
	holder := runID
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:             runID,
		TenantID:       "acme",
		Owner:          "alpha",
		Repo:           "boop",
		PRNumber:       1,
		CommitSHA:      "aaaaaaa",
		BaseRef:        "main",
		InstallationID: appID,
		Status:         store.StatusRunning,
		WorkflowID:     "wf-boop528-lease",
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
		cfg: Config{
			TargetNamespace:  "dev-tools",
			OrchestratorDBOS: true,
		},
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

	// Tick 1: releases the Lease once and settles the Job.
	h.reconcileJobsOnce(ctx)
	if n := leaseUpdates(); n != 1 {
		t.Fatalf("lease updates after tick 1 = %d, want 1", n)
	}
	if n := strings.Count(logs.String(), `"msg":"released lease"`); n != 1 {
		t.Fatalf("released-lease logs after tick 1 = %d, want 1", n)
	}

	// Tick 2: settled Job does not release the Lease a second time.
	h.reconcileJobsOnce(ctx)
	if n := leaseUpdates(); n != 1 {
		t.Fatalf("lease updates after tick 2 = %d, want 1", n)
	}

	// Now a newer Job acquires the Lease and a second release attempt
	// arrives for runID (e.g., after a receiver restart clears the
	// in-memory settled set). It must be logged as a stale release,
	// close the concern (return true), and leave the live holder intact.
	nextHolder := "boop-review-acme-boop-0001038n"
	if _, err := AcquireLease(ctx, kube, "dev-tools", "boop-acme-alpha-boop-lock", nextHolder); err != nil {
		t.Fatalf("AcquireLease nextHolder: %v", err)
	}
	updatesBeforeStale := leaseUpdates()

	settled := h.releaseLeaseForJob(ctx, runID, job)
	if !settled {
		t.Errorf("stale releaseLeaseForJob settled = false, want true (definitive stale release)")
	}
	if n := leaseUpdates(); n != updatesBeforeStale {
		t.Errorf("stale release mutated the Lease: updates = %d, want %d", n, updatesBeforeStale)
	}
	got, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, "boop-acme-alpha-boop-lock", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get lease after stale release: %v", err)
	}
	if got.Spec.HolderIdentity == nil || *got.Spec.HolderIdentity != nextHolder {
		t.Errorf("lease holder = %v, want %q", got.Spec.HolderIdentity, nextHolder)
	}
	if !strings.Contains(logs.String(), "stale release") {
		t.Errorf("expected stale release warning in logs, got:\n%s", logs.String())
	}
}
