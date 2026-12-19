package store

// BOOP-551: the concurrency budget's store-level contract.
//
// The admission check has to be race-free: two submissions arriving
// together must not both take the last free slot. That property is
// only observable if the interleaving is forced, so these tests hold
// the tenant's advisory lock from the test's own transaction and
// watch what the store does while the lock is held.
//
// A test that fires N goroutines at the store and counts the
// admissions does NOT show the property: without the lock, the
// goroutines rarely reach the count before the first one commits, so
// the test passes either way. These tests make the interleaving
// deterministic instead.

import (
	"context"
	"errors"
	"testing"
	"time"
)

// budgetTestStore opens a store on a fresh database.
func budgetTestStore(t *testing.T) *Store {
	t.Helper()
	return newTestStore(t)
}

// budgetOf reads a tenant's resolved budget through the one public
// read that resolves it.
func budgetOf(t *testing.T, s *Store, tenantID string) int {
	t.Helper()
	state, err := s.GetTenantQueueState(context.Background(), tenantID)
	if err != nil {
		t.Fatalf("GetTenantQueueState(%q): %v", tenantID, err)
	}
	return state.Budget
}

// A run row for one pull request of one tenant.
func budgetTestRun(id, tenantID string, pr int) Run {
	return Run{
		ID:       id,
		Owner:    "qubitquilt",
		Repo:     "boop",
		PRNumber: pr,
		TenantID: tenantID,
		Facet:    ProfileReview,
		Attempt:  0,
		Reason:   "pull_request.synchronize",
		Status:   StatusPending,
	}
}

// The admission check takes the tenant's advisory lock BEFORE it
// counts, so a submission that arrives while another one holds the
// lock waits for it and then sees the row the holder wrote.
//
// The test holds the lock itself, so the store's submission is
// guaranteed to arrive while the lock is held: without the lock in
// the store, it would count zero active runs and be admitted.
func TestReserveRunWithinBudget_WaitsForTheTenantsLock(t *testing.T) {
	ctx := context.Background()
	s := budgetTestStore(t)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (id, display_name, plan, max_concurrent_reviews, created_at, updated_at)
		VALUES ('acme', 'acme', 'solo', 1, now(), now())
	`); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	// The test's own transaction holds the tenant's advisory lock and
	// claims the tenant's only slot. The lock is transaction-scoped,
	// so the commit that publishes the row is the commit that
	// releases the lock - which is exactly what makes the
	// interleaving deterministic.
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, tenantLockKey("acme")); err != nil {
		t.Fatalf("take the tenant lock: %v", err)
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO prs (tenant_id, owner, repo, pr_number, state, last_seen_at)
		VALUES ('acme', 'qubitquilt', 'boop', 1, 'open', now())
	`); err != nil {
		t.Fatalf("insert the pull request row: %v", err)
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO runs (
			id, owner, repo, pr_number, commit_sha, base_ref,
			review_number, reason, installation_id, status,
			tenant_id, facet, attempt, anchor_type, anchor_ref,
			created_at, updated_at
		) VALUES ('holder-run', 'qubitquilt', 'boop', 1, 'aaaaaaa', 'main',
			1, 'pull_request.synchronize', 1, 'pending',
			'acme', 'review', 0, 'pr', '1', now(), now())
	`); err != nil {
		t.Fatalf("insert the holder's run: %v", err)
	}

	// The store's submission runs while the lock is held. It must
	// block on the lock rather than count.
	done := make(chan struct{})
	var admitted bool
	var reserveErr error
	go func() {
		defer close(done)
		admitted, reserveErr = s.ReserveRunWithinBudget(ctx, budgetTestRun("late-run", "acme", 2))
	}()

	// Give the submission time to reach the lock and block on it.
	select {
	case <-done:
		t.Fatalf("the submission returned while the tenant's lock was held; it did not wait for the lock")
	case <-time.After(300 * time.Millisecond):
	}

	// The holder commits: the slot becomes visible and the lock is
	// released in the same commit.
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit the holder: %v", err)
	}

	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatalf("the submission did not return after the lock was released")
	}
	if reserveErr != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", reserveErr)
	}
	if admitted {
		t.Errorf("the submission was admitted after the lock was released and the slot was taken")
	}
}

// The count excludes the row the call is about to write, so a
// redelivery that resumes a run already counted as active is
// admitted rather than counted twice.
//
// Without the exclusion, a resume would see itself in the count and
// be refused as if the tenant were at its limit — and the resumed
// review would never run.
func TestReserveRunWithinBudget_ExcludesItsOwnRow(t *testing.T) {
	ctx := context.Background()
	s := budgetTestStore(t)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (id, display_name, plan, max_concurrent_reviews, created_at, updated_at)
		VALUES ('acme', 'acme', 'solo', 1, now(), now())
	`); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	run := budgetTestRun("resume-me", "acme", 7)
	if admitted, err := s.ReserveRunWithinBudget(ctx, run); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if !admitted {
		t.Fatalf("the first submission was not admitted")
	}

	// The same run again: a redelivery of the same delivery.
	if admitted, err := s.ReserveRunWithinBudget(ctx, run); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if !admitted {
		t.Errorf("the redelivery was refused: the run counted itself against the tenant's budget")
	}
}

// A run with no tenant has no budget and no lock: the legacy
// tenant-less shape still writes its row.
func TestReserveRunWithinBudget_ATenantlessRunIsAdmitted(t *testing.T) {
	ctx := context.Background()
	s := budgetTestStore(t)

	run := budgetTestRun("no-tenant-run", "", 3)
	if admitted, err := s.ReserveRunWithinBudget(ctx, run); err != nil {
		t.Fatalf("ReserveRunWithinBudget: %v", err)
	} else if !admitted {
		t.Errorf("a run with no tenant was not admitted")
	}
	if _, err := s.GetRun(ctx, "no-tenant-run"); err != nil {
		t.Errorf("the tenant-less run row was not written: %v", err)
	}
}

// The budget never resolves to zero: zero is the column's "use the
// plan's default", and the resolved budget is a number of reviews or
// the named unlimited value.
//
// The budget is read through the one public read that resolves it, so
// the read the drain uses and the read the admission transaction
// uses resolve the same column the same way.
func TestGetTenantQueueState_TheBudgetNeverResolvesToZero(t *testing.T) {
	ctx := context.Background()
	s := budgetTestStore(t)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (id, display_name, plan, max_concurrent_reviews, created_at, updated_at)
		VALUES ('acme', 'acme', 'solo', 0, now(), now())
	`); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	state, err := s.GetTenantQueueState(ctx, "acme")
	if err != nil {
		t.Fatalf("GetTenantQueueState: %v", err)
	}
	if state.Budget == 0 {
		t.Errorf("the resolved budget is zero, which means two things at once")
	}
	if state.Budget != PlanSpecFor(PlanSolo).MaxConcurrentReviews {
		t.Errorf("budget = %d, want the solo plan's %d", state.Budget, PlanSpecFor(PlanSolo).MaxConcurrentReviews)
	}

	// A tenant that cannot be read is unknown and says so.
	_, err = s.GetTenantQueueState(ctx, "no-such-tenant")
	if !errors.Is(err, ErrUnknownTenant) {
		t.Errorf("err = %v, want ErrUnknownTenant", err)
	}
}

// One call answers the drain's three questions: the queued work,
// the budget that bounds it, and the runs already holding a slot.
//
// The drain used to ask the store three questions, once per queued
// tenant per tick, on the reconciler's tick context that every
// tenant's drain shares.
//
// What this test pins is that ONE call answers all three. It does not
// pin the round trips inside that call: the store could answer the
// three questions with three queries behind one method and every
// assertion here would still pass.
func TestGetTenantQueueState_OneCallAnswersAllThree(t *testing.T) {
	ctx := context.Background()
	s := budgetTestStore(t)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (id, display_name, plan, max_concurrent_reviews, created_at, updated_at)
		VALUES ('acme', 'acme', 'solo', 3, now(), now())
	`); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if err := s.UpsertPendingReview(ctx, PendingReview{
		TenantID:       "acme",
		Owner:          "qubitquilt",
		Repo:           "boop",
		PRNumber:       7,
		HeadSHA:        "aaaaaaa",
		BaseRef:        "main",
		InstallationID: 42,
	}); err != nil {
		t.Fatalf("seed the queued head: %v", err)
	}
	// One run holds a slot: a pending row is the reservation.
	if _, err := s.UpsertRun(ctx, budgetTestRun("run-1", "acme", 7)); err != nil {
		t.Fatalf("seed the active run: %v", err)
	}

	state, err := s.GetTenantQueueState(ctx, "acme")
	if err != nil {
		t.Fatalf("GetTenantQueueState: %v", err)
	}
	if len(state.Pending) != 1 {
		t.Fatalf("the queue holds %d rows, want 1", len(state.Pending))
	}
	if state.Pending[0].PRNumber != 7 {
		t.Errorf("the queued row is PR %d, want 7", state.Pending[0].PRNumber)
	}
	if state.Budget != 3 {
		t.Errorf("budget = %d, want the tenant's own 3", state.Budget)
	}
	if state.ActiveRuns != 1 {
		t.Errorf("active = %d, want the one pending run", state.ActiveRuns)
	}
}

// The budget resolves for a tenant with NOTHING queued.
//
// The read used to be driven by the queued rows, so a tenant whose
// queue was empty read as unlimited - and a consumer that read the
// budget without checking the queue first would have read "no
// limit" for a bounded tenant. The budget is the tenant's, queued
// work or not.
func TestGetTenantQueueState_TheBudgetResolvesWithoutQueuedWork(t *testing.T) {
	ctx := context.Background()
	s := budgetTestStore(t)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (id, display_name, plan, max_concurrent_reviews, created_at, updated_at)
		VALUES ('acme', 'acme', 'solo', 0, now(), now())
	`); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	state, err := s.GetTenantQueueState(ctx, "acme")
	if err != nil {
		t.Fatalf("GetTenantQueueState: %v", err)
	}
	if len(state.Pending) != 0 {
		t.Fatalf("the queue holds %d rows, want none", len(state.Pending))
	}
	if state.Budget != PlanSpecFor(PlanSolo).MaxConcurrentReviews {
		t.Errorf("budget = %d, want the solo plan's %d", state.Budget, PlanSpecFor(PlanSolo).MaxConcurrentReviews)
	}
}

// A tenant that cannot be read is UNKNOWN to the store.
//
// The store resolves no budget for it: it says the tenant is gone.
// The unlimited reading of that lives one layer up - the drain warns
// and stops, because a tenant that cannot be read must not stop its
// reviews.
//
// The queued row outlives the tenant: pr_pending_reviews has no
// foreign key on tenant_id, so a tenant that was deleted leaves its
// queued work behind, and that work has no budget to wait for.
func TestGetTenantQueueState_AMissingTenantIsUnknown(t *testing.T) {
	ctx := context.Background()
	s := budgetTestStore(t)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (id, display_name, plan, max_concurrent_reviews, created_at, updated_at)
		VALUES ('acme', 'acme', 'solo', 3, now(), now())
	`); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if err := s.UpsertPendingReview(ctx, PendingReview{
		TenantID:       "acme",
		Owner:          "qubitquilt",
		Repo:           "boop",
		PRNumber:       7,
		HeadSHA:        "aaaaaaa",
		BaseRef:        "main",
		InstallationID: 42,
	}); err != nil {
		t.Fatalf("seed the queued head: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM tenants WHERE id = $1`, "acme"); err != nil {
		t.Fatalf("delete the tenant: %v", err)
	}
	_, err := s.GetTenantQueueState(ctx, "acme")
	if !errors.Is(err, ErrUnknownTenant) {
		t.Errorf("err = %v, want ErrUnknownTenant", err)
	}
}

// The interface the concurrency tests need, spelled out so the
// compiler keeps the store honest about it.
var _ interface {
	ReserveRunWithinBudget(ctx context.Context, r Run) (bool, error)
	GetTenantQueueState(ctx context.Context, tenantID string) (TenantQueueState, error)
} = (*Store)(nil)

// The budget's setter honours its documented contract.
//
// A missing tenant is a NO-OP, not an error: the same race
// PauseTenant handles. The operator's page is open, they delete the
// tenant, and the page's save lands after the row is gone. That is a
// race the operator won either way, and surfacing it as a failure
// would turn a successful deletion into a red page.
//
// The no-op is REPORTED: the method says it wrote no row, so a
// caller can tell a tenant that was never there from one that took
// the new budget.
func TestSetMaxConcurrentReviews_AMissingTenantIsANoOp(t *testing.T) {
	ctx := context.Background()
	s := budgetTestStore(t)

	written, err := s.SetMaxConcurrentReviews(ctx, "no-such-tenant", 3)
	if err != nil {
		t.Errorf("err = %v, want no error for a missing tenant", err)
	}
	if written {
		t.Errorf("a missing tenant was reported as written")
	}
	if _, err := s.SetMaxConcurrentReviews(ctx, "", 3); err == nil {
		t.Errorf("an empty tenant id was accepted")
	}

	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (id, display_name, plan, max_concurrent_reviews, created_at, updated_at)
		VALUES ('acme', 'acme', 'solo', 0, now(), now())
	`); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	written, err = s.SetMaxConcurrentReviews(ctx, "acme", 4)
	if err != nil {
		t.Errorf("setting the budget of a live tenant: %v", err)
	}
	if !written {
		t.Errorf("a live tenant was reported as not written")
	}
	if got := budgetOf(t, s, "acme"); got != 4 {
		t.Errorf("budget = %d, want 4", got)
	}
}

// The three budget values are three values, and each survives the
// round trip through the column.
//
// The unlimited value is the one that used to disappear: the setter
// clamped every negative number to zero, and zero means the plan's
// default. So "no limit" became "the plan's limit" without a word,
// and an operator had no way to say what they meant.
func TestSetMaxConcurrentReviews_TheThreeValuesSurviveTheColumn(t *testing.T) {
	ctx := context.Background()
	s := budgetTestStore(t)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (id, display_name, plan, max_concurrent_reviews, created_at, updated_at)
		VALUES ('acme', 'acme', 'solo', 0, now(), now())
	`); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	// A positive number is the tenant's own limit.
	if _, err := s.SetMaxConcurrentReviews(ctx, "acme", 7); err != nil {
		t.Fatalf("set 7: %v", err)
	}
	if got := budgetOf(t, s, "acme"); got != 7 {
		t.Errorf("budget = %d, want 7", got)
	}

	// Zero restores the plan's default.
	if _, err := s.SetMaxConcurrentReviews(ctx, "acme", 0); err != nil {
		t.Fatalf("set 0: %v", err)
	}
	if got := budgetOf(t, s, "acme"); got != PlanSpecFor(PlanSolo).MaxConcurrentReviews {
		t.Errorf("budget = %d, want the solo plan's %d", got, PlanSpecFor(PlanSolo).MaxConcurrentReviews)
	}

	// BudgetUnlimited is no limit at all, and it is STORED as such.
	if _, err := s.SetMaxConcurrentReviews(ctx, "acme", BudgetUnlimited); err != nil {
		t.Fatalf("set unlimited: %v", err)
	}
	var column int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT max_concurrent_reviews FROM tenants WHERE id = $1
	`, "acme").Scan(&column); err != nil {
		t.Fatalf("read the column: %v", err)
	}
	if column != BudgetUnlimited {
		t.Errorf("the stored column = %d, want the unlimited value %d", column, BudgetUnlimited)
	}
	if got := budgetOf(t, s, "acme"); got != BudgetUnlimited {
		t.Errorf("budget = %d, want the unlimited value %d", got, BudgetUnlimited)
	}
}

// A value below the unlimited sentinel is rejected, not clamped. A
// clamp would turn a mistake into a limit without saying so.
func TestSetMaxConcurrentReviews_ABelowTheSentinelIsRejected(t *testing.T) {
	ctx := context.Background()
	s := budgetTestStore(t)
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenants (id, display_name, plan, max_concurrent_reviews, created_at, updated_at)
		VALUES ('acme', 'acme', 'solo', 0, now(), now())
	`); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := s.SetMaxConcurrentReviews(ctx, "acme", BudgetUnlimited-1); err == nil {
		t.Errorf("a value below the unlimited sentinel was accepted")
	}
	// The rejected write changed nothing.
	if got := budgetOf(t, s, "acme"); got != PlanSpecFor(PlanSolo).MaxConcurrentReviews {
		t.Errorf("budget = %d, want the plan's default %d", got, PlanSpecFor(PlanSolo).MaxConcurrentReviews)
	}
}
