package webhook

// BOOP-525: the submit edge the review workflow calls. These tests drive
// the real shared submit service (fake K8s, real Postgres) and pin the
// ordering and the idempotency the workflow's first step depends on.

import (
	"context"
	"errors"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	coordinationv1 "k8s.io/api/coordination/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	kubefake "k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

const boop525Lease = "boop-acme-acme-widgets-lock"

// boop525Intent is the intent the workflow hands to the submit edge.
func boop525Intent() ReviewIntent {
	return ReviewIntent{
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
		LeaseName:      boop525Lease,
	}
}

func boop525Setup(t *testing.T) (*Handler, *kubefake.Clientset, *store.Store) {
	t.Helper()
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	lease := &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{Name: boop525Lease, Namespace: "dev-tools"},
	}
	kube := kubefake.NewSimpleClientset([]runtime.Object{lease}...)
	return newSubmitCoreTestHandler(st, kube), kube, st
}

// TestBOOP525_SubmitIntentKeepsTheRunsLeaseJobOrdering proves that step
// 1 delegates to the one submit service. At the instant the Job is
// created, the run row already exists and the Lease is already held by
// this Job — the two halves of the ordering the workflow relies on.
func TestBOOP525_SubmitIntentKeepsTheRunsLeaseJobOrdering(t *testing.T) {
	ctx := context.Background()
	h, kube, st := boop525Setup(t)
	intent := boop525Intent()

	var observations int
	var runExistedAtCreate bool
	kube.PrependReactor("create", "jobs", func(action ktesting.Action) (bool, runtime.Object, error) {
		job := action.(ktesting.CreateAction).GetObject().(*batchv1.Job)
		// The store has its own pool; reading it here is safe. The
		// fake K8s client holds its own lock while a reactor runs,
		// so the Lease state is read from the action log below
		// instead of through kube here (a nested call deadlocks).
		if _, err := st.GetRun(ctx, job.Name); err == nil {
			runExistedAtCreate = true
		}
		observations++
		// Let the default reactor create the object.
		return false, nil, nil
	})

	sub, err := h.SubmitIntent(ctx, intent)
	if err != nil {
		t.Fatalf("SubmitIntent: %v", err)
	}
	if sub.JobName != intent.JobName() || sub.Outcome != "accepted" {
		t.Errorf("submission = %+v, want accepted/%s", sub, intent.JobName())
	}
	if sub.ActiveDeadlineSeconds != 1800 {
		t.Errorf("activeDeadlineSeconds = %d, want 1800 (first review)", sub.ActiveDeadlineSeconds)
	}
	if observations != 1 {
		t.Errorf("the create reactor fired %d times, want 1", observations)
	}
	if !runExistedAtCreate {
		t.Error("the runs row was not written before the Job")
	}
	// The Lease acquire has to precede the Job create. The action log
	// is the fake's own record, read after the call so no reactor
	// re-enters the client's lock.
	leaseUpdateAt, jobCreateAt := -1, -1
	for i, action := range kube.Actions() {
		switch {
		case action.GetResource().Resource == "leases" && action.GetVerb() == "update":
			if leaseUpdateAt < 0 {
				leaseUpdateAt = i
			}
		case action.GetResource().Resource == "jobs" && action.GetVerb() == "create":
			if jobCreateAt < 0 {
				jobCreateAt = i
			}
		}
	}
	if leaseUpdateAt < 0 || jobCreateAt < 0 || leaseUpdateAt >= jobCreateAt {
		t.Errorf("Lease update at action %d, Job create at %d; want the Lease first", leaseUpdateAt, jobCreateAt)
	}

	// The workflow reads the deadline from the Job's own spec. Pin that
	// the number it gets is the number the Job carries.
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, intent.JobName(), metav1.GetOptions{})
	if err != nil {
		t.Fatalf("read the submitted Job: %v", err)
	}
	if job.Spec.ActiveDeadlineSeconds == nil || *job.Spec.ActiveDeadlineSeconds != sub.ActiveDeadlineSeconds {
		t.Errorf("Job deadline = %v, submission deadline = %d", job.Spec.ActiveDeadlineSeconds, sub.ActiveDeadlineSeconds)
	}
}

// TestBOOP525_AResubmitAbsorbsTheDuplicate is the crash case: a step
// that re-runs finds the Job already there and the shared submit service
// answers with a duplicate, which the edge reports as success. There is
// still exactly one Job.
func TestBOOP525_AResubmitAbsorbsTheDuplicate(t *testing.T) {
	ctx := context.Background()
	h, kube, _ := boop525Setup(t)
	intent := boop525Intent()

	first, err := h.SubmitIntent(ctx, intent)
	if err != nil {
		t.Fatalf("first SubmitIntent: %v", err)
	}
	second, err := h.SubmitIntent(ctx, intent)
	if err != nil {
		t.Fatalf("second SubmitIntent (the re-run after a crash): %v", err)
	}
	if first.Outcome != "accepted" || second.Outcome != "duplicate" {
		t.Errorf("outcomes = %q/%q, want accepted/duplicate", first.Outcome, second.Outcome)
	}
	if first.JobName != second.JobName {
		t.Errorf("run ids = %q/%q, want the same identity", first.JobName, second.JobName)
	}
	// PR #1295 TRAP-1: the retry already held the Lease for this Job.
	// The duplicate must not release it while the Job is still running.
	lease, err := kube.CoordinationV1().Leases("dev-tools").Get(ctx, boop525Lease, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("read the Lease: %v", err)
	}
	if lease.Spec.HolderIdentity == nil || *lease.Spec.HolderIdentity != intent.JobName() {
		t.Errorf("Lease holder after the retry = %v, want %q", lease.Spec.HolderIdentity, intent.JobName())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list the Jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Errorf("the cluster holds %d Jobs, want exactly 1", len(jobs.Items))
	}
}

// TestBOOP525_ADuplicateUsesTheExistingJobsDeadline is PR #1295 F1: a
// re-run after a crash rebuilds the Job spec from current config. If
// the effective deadline changed in between, the rebuilt value is not
// the running Job's, and a receive timeout derived from it can expire
// before the real Job can post its terminal status.
func TestBOOP525_ADuplicateUsesTheExistingJobsDeadline(t *testing.T) {
	ctx := context.Background()
	h, kube, _ := boop525Setup(t)
	intent := boop525Intent()

	first, err := h.SubmitIntent(ctx, intent)
	if err != nil {
		t.Fatalf("first SubmitIntent: %v", err)
	}
	if first.ActiveDeadlineSeconds != 1800 {
		t.Fatalf("first deadline = %d, want 1800", first.ActiveDeadlineSeconds)
	}

	// The retry rebuilds a re-review spec (2700) for the same run id.
	// The Job that already exists still carries the first review's 1800.
	retry := intent
	retry.ReviewNumber = 2
	if retry.JobName() != intent.JobName() {
		t.Fatal("the retry changed the run identity")
	}
	second, err := h.SubmitIntent(ctx, retry)
	if err != nil {
		t.Fatalf("retry SubmitIntent: %v", err)
	}
	if second.Outcome != "duplicate" {
		t.Errorf("retry outcome = %q, want duplicate", second.Outcome)
	}
	if second.ActiveDeadlineSeconds != first.ActiveDeadlineSeconds {
		t.Errorf("retry deadline = %d, want the existing Job's %d", second.ActiveDeadlineSeconds, first.ActiveDeadlineSeconds)
	}
	job, err := kube.BatchV1().Jobs("dev-tools").Get(ctx, intent.JobName(), metav1.GetOptions{})
	if err != nil {
		t.Fatalf("read the existing Job: %v", err)
	}
	if job.Spec.ActiveDeadlineSeconds == nil || *job.Spec.ActiveDeadlineSeconds != first.ActiveDeadlineSeconds {
		t.Errorf("the existing Job carries %v, want %d", job.Spec.ActiveDeadlineSeconds, first.ActiveDeadlineSeconds)
	}
}

// TestBOOP525_ARerReviewGetsTheLongerDeadline pins the other arm the
// receive timeout derives from: a re-review's activeDeadlineSeconds is
// 2700, not the first review's 1800.
func TestBOOP525_ARerReviewGetsTheLongerDeadline(t *testing.T) {
	ctx := context.Background()
	h, _, _ := boop525Setup(t)
	intent := boop525Intent()
	intent.ReviewNumber = 2
	intent.Attempt = 1

	sub, err := h.SubmitIntent(ctx, intent)
	if err != nil {
		t.Fatalf("SubmitIntent: %v", err)
	}
	if sub.ActiveDeadlineSeconds != 2700 {
		t.Errorf("activeDeadlineSeconds = %d, want 2700 (re-review)", sub.ActiveDeadlineSeconds)
	}
}

// TestSubmitIntent_ParkedSubmissionReturnsSentinel pins the outcomeQueued
// arm of the submit edge: a held Lease parks the review in
// pr_pending_reviews and returns ErrSubmissionParked, so the workflow can
// treat it as non-terminal instead of a failed submit.
func TestSubmitIntent_ParkedSubmissionReturnsSentinel(t *testing.T) {
	h, kube, st := boop525Setup(t)
	holder := "another-job"
	lease, err := kube.CoordinationV1().Leases("dev-tools").Get(context.Background(), boop525Lease, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("read the Lease: %v", err)
	}
	lease.Spec.HolderIdentity = &holder
	if _, err := kube.CoordinationV1().Leases("dev-tools").Update(context.Background(), lease, metav1.UpdateOptions{}); err != nil {
		t.Fatalf("hold the Lease: %v", err)
	}

	// Bound the Lease acquire so contention returns errLeaseHeld promptly.
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()
	intent := boop525Intent()
	if _, err := h.SubmitIntent(ctx, intent); !errors.Is(err, ErrSubmissionParked) {
		t.Fatalf("SubmitIntent error = %v, want ErrSubmissionParked", err)
	}
	if _, err := st.GetPendingReview(context.Background(), intent.Owner, intent.Repo, intent.PRNumber); err != nil {
		t.Errorf("the parked review was not recorded: %v", err)
	}
}
