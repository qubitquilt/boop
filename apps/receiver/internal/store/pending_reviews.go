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
// monotonicity guarantee lives in the callers, which resolve the PR's
// current head from GitHub before writing, and in handleSynchronize's
// refuse-to-write-through-an-unresolved-head guard. A caller that
// passes a stale SHA can still move the row backwards; do not add a
// third producer without the same resolve. `requested_at` is stamped
// now on insert and on every replace.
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

// DeletePendingReviewByPR removes the PR's pending row without a SHA
// compare. Use it only when the caller has just resolved the PR's
// CURRENT head and submitted a review of it: at that point any pending
// row is older or equal, and leaving it behind would dispatch a
// superseded review later.
func (s *Store) DeletePendingReviewByPR(ctx context.Context, owner, repo string, prNumber int) error {
	if owner == "" || repo == "" || prNumber <= 0 {
		return ErrEmptyPendingReviewKey
	}
	if _, err := s.db.ExecContext(ctx, `
		DELETE FROM pr_pending_reviews
		WHERE owner = $1 AND repo = $2 AND pr_number = $3
	`, owner, repo, prNumber); err != nil {
		return fmt.Errorf("store: delete pending review by PR: %w", err)
	}
	return nil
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
