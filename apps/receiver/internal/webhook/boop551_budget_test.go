package webhook

// BOOP-551: the per-tenant concurrency budget.
//
// Four contracts are under test here:
//
//   - the budget resolves from the tenant's own column, then from the
//     pricing ladder, and never resolves to zero;
//   - the budget admits a tenant's reviews up to its limit and parks
//     the next one;
//   - the admission is race-free: two submissions arriving together
//     cannot both take the last free slot;
//   - the tenant's queue is tenant-scoped, and the reconciler wakes
//     the tenant whose slot freed.

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"

	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	kubefake "k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// The budget resolves from the tenant's own column, then from the
// plan's ladder, and never resolves to zero: zero is the column's
// "use the plan's default", and the resolved budget is always a
// number of reviews or the named unlimited value.
func TestBOOP551_TheBudgetComesFromTheTenantThenThePlan(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t)
	seedTenant(t, s, "acme")

	got, err := s.MaxConcurrentReviewsForTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("MaxConcurrentReviewsForTenant: %v", err)
	}
	if got != store.PlanSpecFor(store.PlanSolo).MaxConcurrentReviews {
		t.Errorf("budget = %d, want the solo plan's %d", got, store.PlanSpecFor(store.PlanSolo).MaxConcurrentReviews)
	}
	if got == 0 {
		t.Errorf("the resolved budget is zero, which is the column's 'use the plan default', not a budget")
	}

	if _, err := s.SetMaxConcurrentReviews(ctx, "acme", 7); err != nil {
		t.Fatalf("SetMaxConcurrentReviews: %v", err)
	}
	got, err = s.MaxConcurrentReviewsForTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("MaxConcurrentReviewsForTenant: %v", err)
	}
	if got != 7 {
		t.Errorf("budget after the override = %d, want 7", got)
	}
}

// A tenant that cannot be read is unlimited, and says so with the
// named value rather than a zero.
func TestBOOP551_AnUnreadableTenantIsUnlimited(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t)

	got, err := s.MaxConcurrentReviewsForTenant(ctx, "no-such-tenant")
	if !errors.Is(err, store.ErrUnknownTenant) {
		t.Errorf("err = %v, want ErrUnknownTenant", err)
	}
	if got != store.BudgetUnlimited {
		t.Errorf("budget = %d, want the named unlimited value %d", got, store.BudgetUnlimited)
	}
}

// The admission: a tenant under its budget is admitted, and a tenant
// at its budget is not.
func TestBOOP551_TheBudgetAdmitsUpToTheLimit(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t)
	seedTenant(t, s, "acme")
	if _, err := s.SetMaxConcurrentReviews(ctx, "acme", 2); err != nil {
		t.Fatalf("SetMaxConcurrentReviews: %v", err)
	}

	run := func(id string, pr int) store.Run {
		return store.Run{
			ID:       id,
			Owner:    "qubitquilt",
			Repo:     "boop",
			PRNumber: pr,
			TenantID: "acme",
			Facet:    store.ProfileReview,
			Attempt:  0,
			Reason:   "pull_request.synchronize",
			Status:   store.StatusPending,
		}
	}

	if _, admitted, err := s.ReserveRunWithinBudget(ctx, run("run-a", 1)); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if !admitted {
		t.Fatalf("the first review was not admitted")
	}
	if _, admitted, err := s.ReserveRunWithinBudget(ctx, run("run-b", 2)); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if !admitted {
		t.Fatalf("the second review was not admitted")
	}
	// The third exceeds the budget of two.
	if _, admitted, err := s.ReserveRunWithinBudget(ctx, run("run-c", 3)); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if admitted {
		t.Fatalf("the third review was admitted past a budget of two")
	}

	// The refused row was not written.
	if _, err := s.GetRun(ctx, "run-c"); !errors.Is(err, store.ErrUnknownRun) {
		t.Errorf("the refused run row exists: %v", err)
	}
	// The admitted rows hold the slots.
	active, err := s.CountActiveRunsForTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("CountActiveRunsForTenant: %v", err)
	}
	if active != 2 {
		t.Errorf("active runs = %d, want 2", active)
	}
}

// The admission is race-free over the public path: eight
// submissions arriving at once against a budget of one admit exactly
// one.
//
// This is a smoke test over the store's API. It is NOT the test that
// pins the ordering: eight goroutines rarely reach the count before
// the first one commits, so this test passes with or without the
// lock. The test that discriminates is in the store package
// (internal/store/concurrency_test.go), where the tenant's advisory
// lock is held from the test's own transaction and the interleaving
// is forced.
func TestBOOP551_ConcurrentSubmissionsAdmitExactlyOne(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t)
	seedTenant(t, s, "acme")
	if _, err := s.SetMaxConcurrentReviews(ctx, "acme", 1); err != nil {
		t.Fatalf("SetMaxConcurrentReviews: %v", err)
	}

	const n = 8
	var wg sync.WaitGroup
	admitted := make([]bool, n)
	errs := make([]error, n)
	wg.Add(n)
	for i := 0; i < n; i++ {
		go func(i int) {
			defer wg.Done()
			_, ok, err := s.ReserveRunWithinBudget(ctx, store.Run{
				ID:       fmt.Sprintf("race-run-%d", i),
				Owner:    "qubitquilt",
				Repo:     "boop",
				PRNumber: i + 1,
				TenantID: "acme",
				Facet:    store.ProfileReview,
				Attempt:  0,
				Reason:   "pull_request.synchronize",
				Status:   store.StatusPending,
			})
			admitted[i] = ok
			errs[i] = err
		}(i)
	}
	wg.Wait()

	granted := 0
	for i := range admitted {
		if errs[i] != nil {
			t.Errorf("submission %d: %v", i, errs[i])
		}
		if admitted[i] {
			granted++
		}
	}
	if granted != 1 {
		t.Errorf("%d of %d concurrent submissions were admitted against a budget of 1", granted, n)
	}
	// The slots the refusals did not take are still free for the
	// tenant: exactly one row exists.
	active, err := s.CountActiveRunsForTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("CountActiveRunsForTenant: %v", err)
	}
	if active != 1 {
		t.Errorf("active runs = %d, want 1", active)
	}
}

// A tenant's budget counts its own runs and nobody else's.
func TestBOOP551_TheBudgetCountsOnlyTheTenant(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t)
	seedTenant(t, s, "acme")
	seedTenant(t, s, "other")

	if _, _, err := s.ReserveRunWithinBudget(ctx, store.Run{
		ID:       "run-a",
		Owner:    "qubitquilt",
		Repo:     "boop",
		PRNumber: 42,
		TenantID: "other",
		Facet:    store.ProfileReview,
		Status:   store.StatusPending,
	}); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	}
	if _, admitted, err := s.ReserveRunWithinBudget(ctx, store.Run{
		ID:       "run-b",
		Owner:    "qubitquilt",
		Repo:     "boop",
		PRNumber: 43,
		TenantID: "acme",
		Facet:    store.ProfileReview,
		Status:   store.StatusPending,
	}); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if !admitted {
		t.Errorf("another tenant's run counted against this tenant's budget")
	}
}

// The tenant's queue: a parked review is listed for its tenant, and
// for no other.
func TestBOOP551_ThePendingQueueIsTenantScoped(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t)

	if err := s.UpsertPendingReview(ctx, store.PendingReview{
		TenantID:       "acme",
		Owner:          "qubitquilt",
		Repo:           "boop",
		PRNumber:       42,
		HeadSHA:        "0123456789abcdef0123456789abcdef01234567",
		BaseRef:        "main",
		InstallationID: 1,
	}); err != nil {
		t.Fatalf("UpsertPendingReview: %v", err)
	}

	mine, err := s.ListPendingReviewsForTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("ListPendingReviewsForTenant: %v", err)
	}
	if len(mine) != 1 || mine[0].PRNumber != 42 {
		t.Fatalf("the tenant's queued reviews = %+v", mine)
	}
	other, err := s.ListPendingReviewsForTenant(ctx, "other")
	if err != nil {
		t.Fatalf("ListPendingReviewsForTenant: %v", err)
	}
	if len(other) != 0 {
		t.Errorf("another tenant's queue is not empty: %+v", other)
	}

	tenants, err := s.ListTenantIDsWithPendingReviews(ctx)
	if err != nil {
		t.Fatalf("ListTenantIDsWithPendingReviews: %v", err)
	}
	if len(tenants) != 1 || tenants[0] != "acme" {
		t.Errorf("the tenants with queued work = %+v, want [acme]", tenants)
	}
}

// The reconciler wakes the tenant whose slot freed. The Job carries
// its tenant in an annotation.
func TestBOOP551_TheTenantDrainIsWokenByATerminalJob(t *testing.T) {
	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:        "boop-review-qubitquilt-boop-abc",
			Annotations: map[string]string{"boop/tenant": "acme", "boop/owner": "qubitquilt", "boop/repo": "boop"},
		},
	}
	tenant, ok := reviewTenantKey(job)
	if !ok || tenant != "acme" {
		t.Errorf("reviewTenantKey = %q, %v", tenant, ok)
	}
	empty := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{Name: "x"}}
	if _, ok := reviewTenantKey(empty); ok {
		t.Errorf("a Job without a tenant annotation produced one")
	}
}

// A failed Job creation releases the tenant's slot.
//
// The run row is written pending before the Job is created, and in the
// isolated mode a pending row IS the budget reservation. A createJob
// failure left it pending, so the slot was held by a row whose Job
// would never exist: the orphan pass only marks running rows, and the
// delivery's redelivery had already been acknowledged. A tenant whose
// budget is one lost its only slot to a single transient failure.
//
// The row is parked rather than closed, because a closed row is
// terminal and a terminal row is read as a duplicate by the retry —
// which would swallow it (BOOP-536).
func TestBOOP551_AFailedJobCreationReleasesTheSlot(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	seedTenant(t, st, "acme")
	if _, err := st.SetMaxConcurrentReviews(ctx, "acme", 1); err != nil {
		t.Fatalf("SetMaxConcurrentReviews: %v", err)
	}
	seedReadyTenantRepo(t, st, "acme", "acme", "boop")

	kube := kubefake.NewSimpleClientset()
	var attempts int32
	kube.PrependReactor("create", "jobs", func(_ ktesting.Action) (bool, runtime.Object, error) {
		if atomic.AddInt32(&attempts, 1) == 1 {
			return true, nil, errors.New("simulated kube outage")
		}
		return false, nil, nil
	})
	h := newSubmitCoreTestHandler(st, kube)
	h.cfg.RepoMode = RepoModeIsolated

	resolved, _, err := h.resolveIntentFromDelivery(ctx, submitJobArgs{
		delivery:         "delivery-boop-551-failed-job",
		owner:            "acme",
		repo:             "boop",
		number:           42,
		headSHA:          "aaaaaaa",
		baseRef:          "main",
		reason:           "pull_request.opened",
		installationID:   67890,
		verifiedTenantID: "acme",
	})
	if err != nil {
		t.Fatalf("resolveIntentFromDelivery: %v", err)
	}
	runID := resolved.Intent.JobName()

	// The Job cannot be created.
	if _, err := h.submitIntent(ctx, resolved); err == nil {
		t.Fatalf("submitIntent returned no error after the Job creation failed")
	}

	run, err := st.GetRun(ctx, runID)
	if err != nil {
		t.Fatalf("GetRun: %v", err)
	}
	if run.Status == store.StatusPending {
		t.Errorf("the run is still pending, so it still holds the tenant's slot")
	}
	if run.Status == store.StatusCanceled || run.Status == store.StatusFailed {
		t.Errorf("the run is %q: a terminal row swallows the delivery's retry", run.Status)
	}
	if run.Status != store.StatusParked {
		t.Errorf("the run is %q, want %q", run.Status, store.StatusParked)
	}

	// The slot is free: the tenant is not charged for a review that
	// never started.
	active, err := st.CountActiveRunsForTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("CountActiveRunsForTenant: %v", err)
	}
	if active != 0 {
		t.Errorf("active runs = %d, want 0: the failed reservation still holds the tenant's slot", active)
	}
}
