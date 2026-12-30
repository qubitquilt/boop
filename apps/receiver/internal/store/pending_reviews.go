package store

// BOOP-303: coalesced mid-run pushes.
//
// A plain `synchronize` delivery used to be acked-ignored. If it
// landed while a review Job was running, that commit was never
// reviewed — the run had already checked out the older head, and no
// later delivery existed to pick it up. The receiver now records the
// newest head in this table and dispatches one follow-up after the
// in-flight run reaches a terminal state.
//
// One row per PR, not per push: a burst of pushes collapses to the
// last SHA. `requested_at` is refreshed on every upsert so an operator
// can see how long the coalesced work has waited.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// PendingReview is the newest un-reviewed head observed while a review
// was in flight.
type PendingReview struct {
	TenantID          string    `json:"tenant_id,omitempty"`
	Owner             string    `json:"owner"`
	Repo              string    `json:"repo"`
	PRNumber          int       `json:"pr_number"`
	HeadSHA           string    `json:"head_sha"`
	BaseRef           string    `json:"base_ref"`
	InstallationID    int64     `json:"installation_id"`
	RequestedAt       time.Time `json:"requested_at"`
	AncestorDeltaJSON string    `json:"ancestor_delta_json,omitempty"`
	Reason            string    `json:"reason,omitempty"`
}

var (
	// ErrUnknownPendingReview is the sentinel GetPendingReview returns
	// when the PR has no coalesced push waiting.
	ErrUnknownPendingReview = errors.New("store: unknown pending review")
	// ErrEmptyPendingReviewKey is the validation error for a missing
	// owner/repo/pr coordinate.
	ErrEmptyPendingReviewKey = errors.New("store: pending review: empty key")
)

func validPendingReview(p PendingReview) error {
	if p.Owner == "" || p.Repo == "" || p.PRNumber <= 0 {
		return ErrEmptyPendingReviewKey
	}
	if p.HeadSHA == "" || p.BaseRef == "" {
		// The same sentinel DeletePendingReview uses for an empty SHA;
		// callers treat "missing coordinate" the same way on both paths.
		return ErrEmptyPendingReviewKey
	}
	if p.InstallationID <= 0 {
		return fmt.Errorf("store: pending review: invalid installation_id %d", p.InstallationID)
	}
	return nil
}

// UpsertPendingReview records (or replaces) the PR's pending head.
// Last write wins BY DESIGN: the store does not compare SHAs. The
// monotonicity guarantee lives in the callers — handleSynchronizeCoalesce
// resolves the PR's current head from GitHub before writing and
// refuses to write through a failed presence read, and
// recordPendingHead writes only over an absent row or one still
// holding the run's own checkout SHA. A caller that passes a stale
// SHA can still move the row backwards; do not add another producer
// without one of those guards. `requested_at` is stamped now on
// insert and on every replace.
func (s *Store) UpsertPendingReview(ctx context.Context, p PendingReview) error {
	if err := validPendingReview(p); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO pr_pending_reviews (
			tenant_id, owner, repo, pr_number, head_sha, base_ref,
			installation_id, requested_at, ancestor_delta_json, reason
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
		ON CONFLICT (owner, repo, pr_number) DO UPDATE SET
			tenant_id           = excluded.tenant_id,
			head_sha            = excluded.head_sha,
			base_ref            = excluded.base_ref,
			installation_id     = excluded.installation_id,
			requested_at        = excluded.requested_at,
			ancestor_delta_json = excluded.ancestor_delta_json,
			reason              = excluded.reason
	`, p.TenantID, p.Owner, p.Repo, p.PRNumber, p.HeadSHA, p.BaseRef,
		p.InstallationID, time.Now().UTC().Format(time.RFC3339Nano),
		p.AncestorDeltaJSON, p.Reason)
	if err != nil {
		return fmt.Errorf("store: upsert pending review: %w", err)
	}
	return nil
}

// GetPendingReview returns the PR's pending head, or
// ErrUnknownPendingReview.
func (s *Store) GetPendingReview(ctx context.Context, owner, repo string, prNumber int) (PendingReview, error) {
	var p PendingReview
	var requestedAt sql.NullTime
	err := s.db.QueryRowContext(ctx, `
		SELECT COALESCE(tenant_id, ''), owner, repo, pr_number, head_sha,
			base_ref, installation_id, requested_at,
			COALESCE(ancestor_delta_json, ''), COALESCE(reason, '')
		FROM pr_pending_reviews
		WHERE owner = $1 AND repo = $2 AND pr_number = $3
	`, owner, repo, prNumber).Scan(
		&p.TenantID, &p.Owner, &p.Repo, &p.PRNumber, &p.HeadSHA,
		&p.BaseRef, &p.InstallationID, &requestedAt,
		&p.AncestorDeltaJSON, &p.Reason,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return PendingReview{}, ErrUnknownPendingReview
		}
		return PendingReview{}, fmt.Errorf("store: get pending review: %w", err)
	}
	if requestedAt.Valid {
		p.RequestedAt = requestedAt.Time
	}
	return p, nil
}

// ListPendingReviewsForRepo returns the PRs with work waiting for this
// repository, oldest request first. The queue drain uses it to start
// exactly one review when the per-repo Lease frees: one row per PR
// coalesces a burst, and the order makes the longest-waiting PR go
// first. An empty result means nothing is queued.
func (s *Store) ListPendingReviewsForRepo(ctx context.Context, owner, repo string) ([]PendingReview, error) {
	if owner == "" || repo == "" {
		return nil, ErrEmptyPendingReviewKey
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT COALESCE(tenant_id, ''), owner, repo, pr_number, head_sha,
			base_ref, installation_id, requested_at,
			COALESCE(ancestor_delta_json, ''), COALESCE(reason, '')
		FROM pr_pending_reviews
		WHERE owner = $1 AND repo = $2
		ORDER BY requested_at ASC
	`, owner, repo)
	if err != nil {
		return nil, fmt.Errorf("store: list pending reviews: %w", err)
	}
	defer rows.Close()
	out := make([]PendingReview, 0)
	for rows.Next() {
		var p PendingReview
		var requestedAt sql.NullTime
		if err := rows.Scan(
			&p.TenantID, &p.Owner, &p.Repo, &p.PRNumber, &p.HeadSHA,
			&p.BaseRef, &p.InstallationID, &requestedAt,
			&p.AncestorDeltaJSON, &p.Reason,
		); err != nil {
			return nil, fmt.Errorf("store: list pending reviews scan: %w", err)
		}
		if requestedAt.Valid {
			p.RequestedAt = requestedAt.Time
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list pending reviews rows: %w", err)
	}
	return out, nil
}

// TenantQueueState is one tenant's queue state: the work waiting for
// a slot, the budget that bounds it, and the runs already holding
// one.
//
// The budget and the active count are resolved for EVERY tenant,
// queued work or not. They used to come out of the queued rows, so
// a tenant with nothing queued read as unlimited - and a consumer
// that read the budget without checking the list first would have
// read "no limit" for a bounded tenant.
type TenantQueueState struct {
	// Pending is the tenant's queued work, oldest request first.
	// Empty when the tenant has nothing queued.
	Pending []PendingReview
	// Budget is the tenant's concurrency budget: a number of reviews,
	// or BudgetUnlimited.
	Budget int
	// ActiveRuns is how many of the tenant's runs hold a slot now.
	ActiveRuns int
}

// GetTenantQueueState reads the tenant's queue state in ONE round trip.
//
// The tenant drain asks three questions of the store - what is
// queued, what the budget is, and how many runs hold a slot - once
// per queued tenant per tick. Three queries meant three round trips
// for one answer, on the reconciler's tick context, where every
// tenant's drain shares the same budget.
//
// A tenant whose row is gone returns ErrUnknownTenant. The drain
// drops that tenant's queued heads: the rows outlive the tenant, and
// nothing else revisits them.
func (s *Store) GetTenantQueueState(ctx context.Context, tenantID string) (TenantQueueState, error) {
	if tenantID == "" {
		return TenantQueueState{}, ErrEmptyPendingReviewKey
	}
	// The query is driven by the TENANT, not by the queued rows: the
	// budget and the active count are the tenant's whatever it has
	// queued, and a query driven by the rows would answer them only
	// for a tenant that has some.
	rows, err := s.db.QueryContext(ctx, `
		SELECT t.max_concurrent_reviews, t.plan, a.active,
			(p.owner IS NOT NULL) AS has_pending,
			COALESCE(p.tenant_id, ''), COALESCE(p.owner, ''), COALESCE(p.repo, ''),
			COALESCE(p.pr_number, 0), COALESCE(p.head_sha, ''), COALESCE(p.base_ref, ''),
			COALESCE(p.installation_id, 0), p.requested_at,
			COALESCE(p.ancestor_delta_json, ''), COALESCE(p.reason, '')
		FROM tenants t
		LEFT JOIN pr_pending_reviews p ON p.tenant_id = t.id
		CROSS JOIN (
			SELECT COUNT(*) AS active FROM runs
			WHERE tenant_id = $1 AND status IN ($2, $3)
		) a
		WHERE t.id = $1
		ORDER BY p.requested_at ASC NULLS LAST
	`, tenantID, string(StatusPending), string(StatusRunning))
	if err != nil {
		return TenantQueueState{}, fmt.Errorf("store: tenant queue state: %w", err)
	}
	defer rows.Close()
	out := TenantQueueState{Budget: BudgetUnlimited}
	var seen bool
	for rows.Next() {
		var column int64
		var plan string
		var active int
		var hasPending bool
		var p PendingReview
		var requestedAt sql.NullTime
		if err := rows.Scan(
			&column, &plan, &active, &hasPending,
			&p.TenantID, &p.Owner, &p.Repo, &p.PRNumber, &p.HeadSHA,
			&p.BaseRef, &p.InstallationID, &requestedAt,
			&p.AncestorDeltaJSON, &p.Reason,
		); err != nil {
			return TenantQueueState{}, fmt.Errorf("store: tenant queue state scan: %w", err)
		}
		seen = true
		out.Budget = budgetFromColumn(column, plan)
		out.ActiveRuns = active
		if !hasPending {
			// The tenant's own row with nothing queued: the LEFT
			// JOIN's empty side. The budget and the count are
			// already read; the queue is empty.
			continue
		}
		if requestedAt.Valid {
			p.RequestedAt = requestedAt.Time
		}
		out.Pending = append(out.Pending, p)
	}
	if err := rows.Err(); err != nil {
		return TenantQueueState{}, fmt.Errorf("store: tenant queue state rows: %w", err)
	}
	if !seen {
		// The tenant row is gone. There is no budget to resolve
		// and nothing the drain can dispatch.
		return TenantQueueState{}, ErrUnknownTenant
	}
	return out, nil
}

// DeletePendingReviewsForTenant drops every queued head of a tenant.
//
// The rows outlive the tenant: pr_pending_reviews has no foreign key
// on tenant_id, so a deleted tenant leaves its queued work behind.
// Nothing else revisits it - the drain cannot, because the tenant's
// row is what it reads - so the rows are dropped when the drain finds
// the tenant gone.
func (s *Store) DeletePendingReviewsForTenant(ctx context.Context, tenantID string) error {
	if tenantID == "" {
		return ErrEmptyPendingReviewKey
	}
	if _, err := s.db.ExecContext(ctx, `
		DELETE FROM pr_pending_reviews WHERE tenant_id = $1
	`, tenantID); err != nil {
		return fmt.Errorf("store: delete pending reviews for tenant: %w", err)
	}
	return nil
}

// ListTenantIDsWithPendingReviews returns the tenants that have work
// waiting, without duplicates.
//
// The tenant drain needs this because a tenant whose submissions were
// parked on its concurrency budget has no live Job of its own: its
// work would wait for some other tenant's review to end before
// anything woke it.
func (s *Store) ListTenantIDsWithPendingReviews(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT tenant_id
		FROM pr_pending_reviews
		WHERE tenant_id <> ''
	`)
	if err != nil {
		return nil, fmt.Errorf("store: list tenants with pending reviews: %w", err)
	}
	defer rows.Close()
	out := make([]string, 0)
	for rows.Next() {
		var tenantID string
		if err := rows.Scan(&tenantID); err != nil {
			return nil, fmt.Errorf("store: list tenants with pending reviews scan: %w", err)
		}
		out = append(out, tenantID)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list tenants with pending reviews rows: %w", err)
	}
	return out, nil
}

// DeletePendingReview removes the PR's pending head ONLY when it still
// matches headSHA. The compare is the concurrency guard: a newer push
// that replaced the row between the read and the delete must survive,
// or the follow-up Job would review a commit the author already
// superseded and the newest push would be lost.
func (s *Store) DeletePendingReview(ctx context.Context, owner, repo string, prNumber int, headSHA string) error {
	if owner == "" || repo == "" || prNumber <= 0 || headSHA == "" {
		return ErrEmptyPendingReviewKey
	}
	_, err := s.db.ExecContext(ctx, `
		DELETE FROM pr_pending_reviews
		WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4
	`, owner, repo, prNumber, headSHA)
	if err != nil {
		return fmt.Errorf("store: delete pending review: %w", err)
	}
	return nil
}

// ParkedCleanup transitions a run created for a parked submission
// (no Job was submitted) to StatusCanceled and deletes its pending
// review row in one transaction. It is called only in DBOS mode where
// the queue drain does not run; in non-DBOS mode a parked run is left
// for the drain to eventually dispatch.
//
// The coordinates are validated before any write so an invalid pending
// key cannot cancel the run and leave the row behind. The run update
// is guarded to non-terminal statuses (queued, pending, running,
// parked): UpdateRunStatus's regression guard would allow a succeeded,
// failed, or canceled row to take the parked error message over its
// own. The delete is head-guarded so a newer push that replaced the
// pending row survives. Both writes commit together or neither does,
// as in RollbackQueuedRun and CreateRerun.
func (s *Store) ParkedCleanup(ctx context.Context, runID string, owner, repo string, prNumber int, headSHA string) error {
	if runID == "" {
		return errors.New("store: ParkedCleanup: empty run id")
	}
	if owner == "" || repo == "" || prNumber <= 0 || headSHA == "" {
		return ErrEmptyPendingReviewKey
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin parked cleanup tx: %w", err)
	}
	defer tx.Rollback()

	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := tx.ExecContext(ctx, `
		UPDATE runs SET
			status     = $1,
			ended_at   = $2,
			error      = COALESCE(NULLIF($3, ''), error),
			updated_at = $2
		WHERE id = $4
		  AND status IN ('queued', 'pending', 'running', 'parked')
	`, string(StatusCanceled), now, "parked: review was not submitted", runID); err != nil {
		return fmt.Errorf("store: parked cleanup: update run status: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM pr_pending_reviews
		WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4
	`, owner, repo, prNumber, headSHA); err != nil {
		return fmt.Errorf("store: parked cleanup: delete pending review: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit parked cleanup tx: %w", err)
	}
	return nil
}
