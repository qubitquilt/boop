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

	state, err := s.GetTenantQueueState(ctx, "acme")
	if err != nil {
		t.Fatalf("GetTenantQueueState: %v", err)
	}
	got := state.Budget
	if got != store.PlanSpecFor(store.PlanTeam).MaxConcurrentReviews {
		t.Errorf("budget = %d, want the seeded plan's %d", got, store.PlanSpecFor(store.PlanTeam).MaxConcurrentReviews)
	}
	if got == 0 {
		t.Errorf("the resolved budget is zero, which is the column's 'use the plan default', not a budget")
	}

	if _, err := s.SetMaxConcurrentReviews(ctx, "acme", 7); err != nil {
		t.Fatalf("SetMaxConcurrentReviews: %v", err)
	}
	state, err = s.GetTenantQueueState(ctx, "acme")
	if err != nil {
		t.Fatalf("GetTenantQueueState: %v", err)
	}
	if state.Budget != 7 {
		t.Errorf("budget after the override = %d, want 7", state.Budget)
	}
}

// A tenant that cannot be read is UNKNOWN to the store.
//
// The store does not resolve it to a budget at all: it says the
// tenant is gone. The unlimited reading of that is one layer up -
// the drain warns and stops, because a tenant that cannot be read
// must not stop its reviews.
func TestBOOP551_AnUnreadableTenantIsUnknown(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t)

	_, err := s.GetTenantQueueState(ctx, "no-such-tenant")
	if !errors.Is(err, store.ErrUnknownTenant) {
		t.Errorf("err = %v, want ErrUnknownTenant", err)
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

	if admitted, err := s.ReserveRunWithinBudget(ctx, run("run-a", 1)); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if !admitted {
		t.Fatalf("the first review was not admitted")
	}
	if admitted, err := s.ReserveRunWithinBudget(ctx, run("run-b", 2)); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if !admitted {
		t.Fatalf("the second review was not admitted")
	}
	// The third exceeds the budget of two.
	if admitted, err := s.ReserveRunWithinBudget(ctx, run("run-c", 3)); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if admitted {
		t.Fatalf("the third review was admitted past a budget of two")
	}

	// The refused row was not written.
	if _, err := s.GetRun(ctx, "run-c"); !errors.Is(err, store.ErrUnknownRun) {
		t.Errorf("the refused run row exists: %v", err)
	}
	// The admitted rows hold the slots.
	state, err := s.GetTenantQueueState(ctx, "acme")
	if err != nil {
		t.Fatalf("GetTenantQueueState: %v", err)
	}
	if state.ActiveRuns != 2 {
		t.Errorf("active runs = %d, want 2", state.ActiveRuns)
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
			ok, err := s.ReserveRunWithinBudget(ctx, store.Run{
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
	state, err := s.GetTenantQueueState(ctx, "acme")
	if err != nil {
		t.Fatalf("GetTenantQueueState: %v", err)
	}
	if state.ActiveRuns != 1 {
		t.Errorf("active runs = %d, want 1", state.ActiveRuns)
	}
}

// A tenant's budget counts its own runs and nobody else's.
func TestBOOP551_TheBudgetCountsOnlyTheTenant(t *testing.T) {
	ctx := context.Background()
	s := openTestStore(t)
	seedTenant(t, s, "acme")
	seedTenant(t, s, "other")

	if admitted, err := s.ReserveRunWithinBudget(ctx, store.Run{
		ID:       "run-a",
		Owner:    "qubitquilt",
		Repo:     "boop",
		PRNumber: 42,
		TenantID: "other",
		Facet:    store.ProfileReview,
		Status:   store.StatusPending,
	}); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if !admitted {
		// The other tenant's own reservation has to hold its slot:
		// without it, acme's run below is admitted trivially and the
		// test proves nothing about the tenant scoping.
		t.Fatal("the other tenant's reservation was refused")
	}
	if admitted, err := s.ReserveRunWithinBudget(ctx, store.Run{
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
	// The queue read is driven by the tenant, so both tenants have
	// to exist for the read to answer.
	seedTenant(t, s, "acme")
	seedTenant(t, s, "other")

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

	mine, err := s.GetTenantQueueState(ctx, "acme")
	if err != nil {
		t.Fatalf("GetTenantQueueState: %v", err)
	}
	if len(mine.Pending) != 1 || mine.Pending[0].PRNumber != 42 {
		t.Fatalf("the tenant's queued reviews = %+v", mine.Pending)
	}
	other, err := s.GetTenantQueueState(ctx, "other")
	if err != nil {
		t.Fatalf("GetTenantQueueState: %v", err)
	}
	if len(other.Pending) != 0 {
		t.Errorf("another tenant's queue is not empty: %+v", other.Pending)
	}

	tenants, err := s.ListTenantIDsWithPendingReviews(ctx)
	if err != nil {
		t.Fatalf("ListTenantIDsWithPendingReviews: %v", err)
	}
	if len(tenants) != 1 || tenants[0] != "acme" {
		t.Errorf("the tenants with queued work = %+v, want [acme]", tenants)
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
	state, err := st.GetTenantQueueState(ctx, "acme")
	if err != nil {
		t.Fatalf("GetTenantQueueState: %v", err)
	}
	if state.ActiveRuns != 0 {
		t.Errorf("active runs = %d, want 0: the failed reservation still holds the tenant's slot", state.ActiveRuns)
	}
}
