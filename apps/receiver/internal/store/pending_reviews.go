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
	TenantID       string    `json:"tenant_id,omitempty"`
	Owner          string    `json:"owner"`
	Repo           string    `json:"repo"`
	PRNumber       int       `json:"pr_number"`
	HeadSHA        string    `json:"head_sha"`
	BaseRef        string    `json:"base_ref"`
	InstallationID int64     `json:"installation_id"`
	RequestedAt    time.Time `json:"requested_at"`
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
			installation_id, requested_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		ON CONFLICT (owner, repo, pr_number) DO UPDATE SET
			tenant_id       = excluded.tenant_id,
			head_sha        = excluded.head_sha,
			base_ref        = excluded.base_ref,
			installation_id = excluded.installation_id,
			requested_at    = excluded.requested_at
	`, p.TenantID, p.Owner, p.Repo, p.PRNumber, p.HeadSHA, p.BaseRef,
		p.InstallationID, time.Now().UTC().Format(time.RFC3339Nano))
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
			base_ref, installation_id, requested_at
		FROM pr_pending_reviews
		WHERE owner = $1 AND repo = $2 AND pr_number = $3
	`, owner, repo, prNumber).Scan(
		&p.TenantID, &p.Owner, &p.Repo, &p.PRNumber, &p.HeadSHA,
		&p.BaseRef, &p.InstallationID, &requestedAt,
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
			base_ref, installation_id, requested_at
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

// ListPendingReviewsForTenant returns the PRs with work waiting for
// this tenant, across every one of its repositories, oldest request
// first.
//
// The per-tenant drain uses it: a tenant's budget is a property of
// the tenant, so the work that waits for a slot is the tenant's
// work, not one repository's. The order makes the longest-waiting
// request go first, which is what an operator watching a queue
// expects. An empty result means nothing is queued.
func (s *Store) ListPendingReviewsForTenant(ctx context.Context, tenantID string) ([]PendingReview, error) {
	if tenantID == "" {
		return nil, ErrEmptyPendingReviewKey
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT COALESCE(tenant_id, ''), owner, repo, pr_number, head_sha,
			base_ref, installation_id, requested_at
		FROM pr_pending_reviews
		WHERE tenant_id = $1
		ORDER BY requested_at ASC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list pending reviews for tenant: %w", err)
	}
	defer rows.Close()
	out := make([]PendingReview, 0)
	for rows.Next() {
		var p PendingReview
		var requestedAt sql.NullTime
		if err := rows.Scan(
			&p.TenantID, &p.Owner, &p.Repo, &p.PRNumber, &p.HeadSHA,
			&p.BaseRef, &p.InstallationID, &requestedAt,
		); err != nil {
			return nil, fmt.Errorf("store: list pending reviews for tenant scan: %w", err)
		}
		if requestedAt.Valid {
			p.RequestedAt = requestedAt.Time
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list pending reviews for tenant rows: %w", err)
	}
	return out, nil
}

// TenantQueueState is one tenant's queue state: the work waiting for
// a slot, the budget that bounds it, and the runs already holding
// one.
type TenantQueueState struct {
	// Pending is the tenant's queued work, oldest request first.
	Pending []PendingReview
	// Budget is the tenant's concurrency budget: a number of reviews,
	// or BudgetUnlimited.
	Budget int
	// Active is how many of the tenant's runs hold a slot now.
	Active int
}

// TenantQueueState reads the tenant's queue state in ONE round trip.
//
// The tenant drain asks three questions of the store - what is
// queued, what the budget is, and how many runs hold a slot - once
// per queued tenant per tick. Three queries meant three round trips
// for one answer, on the reconciler's tick context, where every
// tenant's drain shares the same budget.
//
// A tenant that cannot be read returns ErrUnknownTenant. The drain
// treats that as no limit, which is the answer the three-query path
// gave it: a tenant that cannot be read must not stop its reviews.
func (s *Store) TenantQueueState(ctx context.Context, tenantID string) (TenantQueueState, error) {
	if tenantID == "" {
		return TenantQueueState{}, ErrEmptyPendingReviewKey
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT COALESCE(p.tenant_id, ''), p.owner, p.repo, p.pr_number,
			p.head_sha, p.base_ref, p.installation_id, p.requested_at,
			t.budget_col, t.plan, a.active
		FROM pr_pending_reviews p
		LEFT JOIN (
			SELECT max_concurrent_reviews AS budget_col, plan
			FROM tenants WHERE id = $1
		) t ON true
		CROSS JOIN (
			SELECT COUNT(*) AS active FROM runs
			WHERE tenant_id = $1 AND status IN ($2, $3)
		) a
		WHERE p.tenant_id = $1
		ORDER BY p.requested_at ASC
	`, tenantID, string(StatusPending), string(StatusRunning))
	if err != nil {
		return TenantQueueState{}, fmt.Errorf("store: tenant queue state: %w", err)
	}
	defer rows.Close()
	// The zero value is not a budget: a resolved budget is a number
	// of reviews or BudgetUnlimited, never zero.
	out := TenantQueueState{Budget: BudgetUnlimited}
	for rows.Next() {
		var p PendingReview
		var requestedAt sql.NullTime
		var column sql.NullInt64
		var plan sql.NullString
		var active int
		if err := rows.Scan(
			&p.TenantID, &p.Owner, &p.Repo, &p.PRNumber, &p.HeadSHA,
			&p.BaseRef, &p.InstallationID, &requestedAt,
			&column, &plan, &active,
		); err != nil {
			return TenantQueueState{}, fmt.Errorf("store: tenant queue state scan: %w", err)
		}
		if !column.Valid || !plan.Valid {
			// The tenant row is gone. There is no budget to
			// resolve and nothing the drain can dispatch.
			return TenantQueueState{}, ErrUnknownTenant
		}
		if requestedAt.Valid {
			p.RequestedAt = requestedAt.Time
		}
		out.Pending = append(out.Pending, p)
		out.Budget = budgetFromColumn(column.Int64, plan.String)
		out.Active = active
	}
	if err := rows.Err(); err != nil {
		return TenantQueueState{}, fmt.Errorf("store: tenant queue state rows: %w", err)
	}
	return out, nil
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
