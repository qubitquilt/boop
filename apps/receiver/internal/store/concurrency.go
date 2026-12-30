package store

// BOOP-551: the per-tenant concurrency budget.
//
// A tenant's budget is how many reviews it may have in flight at
// once. It replaces the per-repo Lease as the admission control: in
// the isolated mode each review has its own working tree, so nothing
// two reviews of one repository share needs a lock, and the only
// question left is how many of them run at the same time.
//
// The budget is enforced at submit time, and the check has to be
// race-free. Two submissions that arrive together must not both see
// the last free slot and both take it, so the count and the write
// that reserves the slot happen in one transaction under a
// per-tenant advisory lock.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"hash/fnv"
	"time"
)

// BudgetUnlimited is the budget that admits every review: the tenant
// has no limit of its own, or the limit could not be read.
//
// It is a named value rather than a zero because zero already means
// something else in this feature: the tenants.max_concurrent_reviews
// COLUMN reads zero as "use the plan's default". Two meanings for one
// number in one feature is how a caller ends up passing an
// error-zero as a real limit.
//
// A budget of zero is never a limit: every plan's default is at
// least one, and a tenant's own column of zero means the plan's
// default, not "no reviews".
//
// The same value is the COLUMN's encoding for "no limit". The
// column reads three things:
//
//	-1  no limit at all (BudgetUnlimited);
//	 0  the plan's default applies;
//	> 0  the tenant's own limit.
//
// Without a stored value for the first of those, an operator could
// only ever replace a limit with a different limit: the setter
// clamped every negative number to zero, so a request for "no
// limit" silently became the plan's default.
const BudgetUnlimited = -1

// SetMaxConcurrentReviews sets the tenant's own budget, and reports
// whether a tenant row was written.
//
// The budget is one of three things:
//
//   - a positive number: the tenant's own limit;
//   - zero: the plan's default applies;
//   - BudgetUnlimited: no limit at all.
//
// A value below BudgetUnlimited is REJECTED, not clamped. A clamp
// would turn a mistake into a limit without saying so, which is how
// the unlimited value used to disappear: every negative number
// became zero, and zero means the plan's default.
//
// A missing tenant is a NO-OP, not an error: the same race
// PauseTenant handles. The operator's page is open, they delete the
// tenant, and the page's save lands after the row is gone. That is a
// race the operator won either way, and surfacing it as a failure
// would turn a successful deletion into a red page.
//
// The no-op is REPORTED, not swallowed: the method returns false
// when it wrote no row, so a caller can tell a tenant that was
// never there from one that took the new budget. The console
// surface, when it lands, needs that distinction - a mistyped
// tenant id would otherwise look exactly like a saved budget.
//
// There is no production caller yet. The admin console does not
// expose the budget, so the column is written through the store by
// an operator; this method remains the column's only writer until
// the console ships.
func (s *Store) SetMaxConcurrentReviews(ctx context.Context, tenantID string, n int) (bool, error) {
	if s == nil {
		return false, errors.New("store: set max concurrent reviews: nil store")
	}
	if tenantID == "" {
		return false, errors.New("store: set max concurrent reviews: empty tenant id")
	}
	if n < BudgetUnlimited {
		return false, fmt.Errorf("store: set max concurrent reviews: %d is below the unlimited sentinel %d", n, BudgetUnlimited)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tenants
		SET max_concurrent_reviews = $2, updated_at = now()
		WHERE id = $1
	`, tenantID, n)
	if err != nil {
		return false, fmt.Errorf("store: set max concurrent reviews: %w", err)
	}
	// An UPDATE that matches no row is a missing tenant. The row
	// count is read to say so, and the outcome is the same no-op
	// PauseTenant gives.
	written, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: set max concurrent reviews rows: %w", err)
	}
	return written > 0, nil
}

// advisoryLockKey returns a 64-bit advisory lock key by hashing
// namespace+id with FNV-1a.  Any stable 63-bit constant works —
// the advisory lock namespace is per database.  The namespace prefix
// keeps keys distinct across lock owners.
func advisoryLockKey(namespace, id string) int64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(namespace + id))
	return int64(h.Sum64())
}

// tenantLockKey is the advisory lock key for a tenant's admission
// check. The hash is FNV-1a over the tenant id: the key only has
// to be stable within one database and distinct between tenants,
// and the advisory lock namespace is per database.
func tenantLockKey(tenantID string) int64 {
	return advisoryLockKey("tenant:", tenantID)
}

// ReserveRunWithinBudget writes the run row when the tenant is
// under its concurrency budget, and reports false when it is not.
//
// The whole check is one transaction under the tenant's advisory
// lock, so two submissions arriving together cannot both take the
// last free slot: the second one waits for the first to commit and
// then sees the row the first wrote.
//
// The budget is resolved INSIDE the transaction, not by the caller.
// Resolving it outside meant the number could be read a moment before
// the transaction that relies on it began, so a read failure in
// between silently turned a bounded tenant into an unbounded one. The
// same transaction that reads the budget is the one that enforces
// it.
//
// The count excludes the row this call is about to write, so a
// redelivery that resumes a run already counted as active is
// admitted rather than counted twice.
//
// A run with no tenant (the legacy tenant-less shape) has no budget
// and no lock: the row is written and the call reports admitted.
//
// The row is written exactly as UpsertRun writes it — the same
// helper, inside the same transaction shape — so a migration that
// adds a runs column cannot under-write a row on this path.
//
// The stored row is not read back. It used to be, and a read that
// failed after the commit turned a committed reservation into a
// caller-visible error: the row was written, and the caller saw a
// failure. The call reports whether the reservation was admitted.
// ReserveDenyReason explains why a run reservation was not admitted.
type ReserveDenyReason string

const (
	ReserveDenyNone   ReserveDenyReason = ""
	ReserveDenyBudget ReserveDenyReason = "budget"
	ReserveDenyStack  ReserveDenyReason = "stack"
)

// stackLockKey is the advisory lock key for a tenantless stack's
// serialization check.
func stackLockKey(stackRootKey string) int64 {
	return advisoryLockKey("stack:", stackRootKey)
}

func (s *Store) ReserveRunWithinBudget(ctx context.Context, r Run) (bool, error) {
	admitted, _, err := s.ReserveRunWithinBudgetWithReason(ctx, r)
	return admitted, err
}

// ReserveRunWithinBudgetWithReason is ReserveRunWithinBudget with the
// denial reason surfaced so callers can distinguish tenant concurrency
// budget contention from same-stack serialization (#1367).
func (s *Store) ReserveRunWithinBudgetWithReason(ctx context.Context, r Run) (bool, ReserveDenyReason, error) {
	if s == nil {
		return false, ReserveDenyNone, errors.New("store: reserve run: nil store")
	}
	if r.ID == "" {
		return false, ReserveDenyNone, errors.New("store: reserve run: empty id")
	}
	now := time.Now().UTC()
	if r.CreatedAt.IsZero() {
		r.CreatedAt = now
	}
	if r.StartedAt.IsZero() && r.EnqueuedAt == nil {
		createdAt := r.CreatedAt
		r.EnqueuedAt = &createdAt
	}
	r.UpdatedAt = now
	if err := normalizeAnchor(&r); err != nil {
		return false, ReserveDenyNone, err
	}
	normalizeStackRootKey(&r)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, ReserveDenyNone, fmt.Errorf("store: begin reserve run tx: %w", err)
	}
	defer tx.Rollback()

	if r.TenantID != "" {
		// The lock is held to the end of the transaction, so the
		// count below and the insert after it see one another.
		if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, tenantLockKey(r.TenantID)); err != nil {
			return false, ReserveDenyNone, fmt.Errorf("store: reserve run: lock tenant: %w", err)
		}
		budget, err := s.maxConcurrentReviewsTx(ctx, tx, r.TenantID)
		if err != nil {
			return false, ReserveDenyNone, err
		}
		if budget != BudgetUnlimited {
			var active int
			if err := tx.QueryRowContext(ctx, `
				SELECT COUNT(*) FROM runs
				WHERE tenant_id = $1
				  AND status IN ($2, $3)
				  AND id <> $4
			`, r.TenantID, string(StatusPending), string(StatusRunning), r.ID).Scan(&active); err != nil {
				return false, ReserveDenyNone, fmt.Errorf("store: reserve run: count active: %w", err)
			}
			if active >= budget {
				return false, ReserveDenyBudget, nil
			}
		}
		if r.StackRootKey != "" {
			var stackActive int
			if err := tx.QueryRowContext(ctx, `
				SELECT COUNT(*) FROM runs
				WHERE tenant_id = $1
				  AND stack_root_key = $2
				  AND status IN ($3, $4)
				  AND id <> $5
			`, r.TenantID, r.StackRootKey, string(StatusPending), string(StatusRunning), r.ID).Scan(&stackActive); err != nil {
				return false, ReserveDenyNone, fmt.Errorf("store: reserve run: count active stack: %w", err)
			}
			if stackActive > 0 {
				return false, ReserveDenyStack, nil
			}
		}
	} else if r.StackRootKey != "" {
		if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, stackLockKey(r.StackRootKey)); err != nil {
			return false, ReserveDenyNone, fmt.Errorf("store: reserve run: lock stack: %w", err)
		}
		var stackActive int
		if err := tx.QueryRowContext(ctx, `
			SELECT COUNT(*) FROM runs
			WHERE stack_root_key = $1
			  AND status IN ($2, $3)
			  AND id <> $4
		`, r.StackRootKey, string(StatusPending), string(StatusRunning), r.ID).Scan(&stackActive); err != nil {
			return false, ReserveDenyNone, fmt.Errorf("store: reserve run: count active stack: %w", err)
		}
		if stackActive > 0 {
			return false, ReserveDenyStack, nil
		}
	}

	if r.TenantID != "" {
		if err := ensurePR(ctx, tx, r.TenantID, r.Owner, r.Repo, r.PRNumber); err != nil {
			return false, ReserveDenyNone, err
		}
	}

	if err := upsertRunTx(ctx, tx, r); err != nil {
		return false, ReserveDenyNone, err
	}
	if err := tx.Commit(); err != nil {
		return false, ReserveDenyNone, fmt.Errorf("store: commit reserve run tx: %w", err)
	}
	return true, ReserveDenyNone, nil
}

// ReserveRunForStack serializes same-stack submissions in legacy (shared)
// mode without applying the per-tenant concurrency budget (#1367).
// Non-stacked runs (empty StackRootKey) are written directly like UpsertRun.
func (s *Store) ReserveRunForStack(ctx context.Context, r Run) (bool, error) {
	if s == nil {
		return false, errors.New("store: reserve run for stack: nil store")
	}
	if r.ID == "" {
		return false, errors.New("store: reserve run for stack: empty id")
	}
	normalizeStackRootKey(&r)
	if r.StackRootKey == "" {
		_, err := s.UpsertRun(ctx, r)
		return err == nil, err
	}
	now := time.Now().UTC()
	if r.CreatedAt.IsZero() {
		r.CreatedAt = now
	}
	if r.StartedAt.IsZero() && r.EnqueuedAt == nil {
		createdAt := r.CreatedAt
		r.EnqueuedAt = &createdAt
	}
	r.UpdatedAt = now
	if err := normalizeAnchor(&r); err != nil {
		return false, err
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, fmt.Errorf("store: begin reserve stack tx: %w", err)
	}
	defer tx.Rollback()

	lockKey := stackLockKey(r.StackRootKey)
	if r.TenantID != "" {
		lockKey = tenantLockKey(r.TenantID)
	}
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock($1)`, lockKey); err != nil {
		return false, fmt.Errorf("store: reserve stack: lock: %w", err)
	}

	var stackActive int
	if r.TenantID != "" {
		err = tx.QueryRowContext(ctx, `
			SELECT COUNT(*) FROM runs
			WHERE tenant_id = $1
			  AND stack_root_key = $2
			  AND status IN ($3, $4)
			  AND id <> $5
		`, r.TenantID, r.StackRootKey, string(StatusPending), string(StatusRunning), r.ID).Scan(&stackActive)
	} else {
		err = tx.QueryRowContext(ctx, `
			SELECT COUNT(*) FROM runs
			WHERE stack_root_key = $1
			  AND status IN ($2, $3)
			  AND id <> $4
		`, r.StackRootKey, string(StatusPending), string(StatusRunning), r.ID).Scan(&stackActive)
	}
	if err != nil {
		return false, fmt.Errorf("store: reserve stack: count active: %w", err)
	}
	if stackActive > 0 {
		return false, nil
	}

	if r.TenantID != "" {
		if err := ensurePR(ctx, tx, r.TenantID, r.Owner, r.Repo, r.PRNumber); err != nil {
			return false, err
		}
	}
	if err := upsertRunTx(ctx, tx, r); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("store: commit reserve stack tx: %w", err)
	}
	return true, nil
}

// maxConcurrentReviewsTx resolves the tenant's budget inside the
// caller's transaction.
//
// The tenant's own column wins when it is set; otherwise the plan's
// default applies.
//
// A tenant whose row is MISSING resolves to BudgetUnlimited: an
// unreadable tenant must not stop its reviews, and the run row's own
// tenant foreign key means the write would fail anyway. A read that
// FAILS for any other reason returns the sentinel WITH the error, and
// the caller aborts on it - the review stops and GitHub retries.
func (s *Store) maxConcurrentReviewsTx(ctx context.Context, tx *sql.Tx, tenantID string) (int, error) {
	var column int64
	var plan string
	err := tx.QueryRowContext(ctx, `
		SELECT max_concurrent_reviews, plan FROM tenants WHERE id = $1
	`, tenantID).Scan(&column, &plan)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return BudgetUnlimited, nil
		}
		return BudgetUnlimited, fmt.Errorf("store: resolve concurrency budget: %w", err)
	}
	return budgetFromColumn(column, plan), nil
}

// budgetFromColumn resolves a budget from the tenant's own column and
// the plan's default.
//
// The column carries three values:
//
//	-1  no limit at all (BudgetUnlimited);
//	 0  the plan's default applies;
//	> 0  the tenant's own limit.
//
// A plan whose own default is not a positive number means no limit:
// there is no budget to enforce, so every review is admitted.
func budgetFromColumn(column int64, plan string) int {
	if column == BudgetUnlimited {
		return BudgetUnlimited
	}
	if column > 0 {
		return int(column)
	}
	budget := PlanSpecFor(TenantPlan(plan)).MaxConcurrentReviews
	if budget <= 0 {
		return BudgetUnlimited
	}
	return budget
}
