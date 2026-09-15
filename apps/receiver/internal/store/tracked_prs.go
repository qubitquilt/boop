package store

// BOOP-272: the tracked-PR store. One row per PR the
// receiver has seen for a tenant, whether or not a review
// was triggered. The webhook upsert owns the descriptive
// columns (SHAs, author, title, state, last_seen_at); the
// review pipeline owns review_status + last_review_run_id
// through MarkPRReviewStatus — the two never write each
// other's columns, so a re-seen PR never resets its review
// state and a completed review is never overwritten by a
// webhook.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// ErrUnknownTrackedPR is the sentinel GetTrackedPR returns
// when no row matches, and MarkPRReviewStatus when the
// status transition has no row to land on (the PR webhook
// that would have created it never arrived).
var ErrUnknownTrackedPR = errors.New("store: unknown tracked_pr")

// TrackedPRState is the PR's lifecycle on GitHub, mapped
// from the webhook payload's (action, merged) pair.
type TrackedPRState string

const (
	PRStateOpen   TrackedPRState = "open"
	PRStateClosed TrackedPRState = "closed"
	PRStateMerged TrackedPRState = "merged"
)

// validTrackedPRState reports whether the state is one of
// the three the schema allows.
func validTrackedPRState(s TrackedPRState) bool {
	switch s {
	case PRStateOpen, PRStateClosed, PRStateMerged:
		return true
	}
	return false
}

// TrackedPRReviewStatus is the review pipeline's state for
// the PR. Owned by MarkPRReviewStatus; `none` is the
// default for a PR that has never been reviewed, `skipped`
// the answer for a review request that never became a Job.
type TrackedPRReviewStatus string

const (
	PRReviewNone     TrackedPRReviewStatus = "none"
	PRReviewInFlight TrackedPRReviewStatus = "in_flight"
	PRReviewReviewed TrackedPRReviewStatus = "reviewed"
	PRReviewSkipped  TrackedPRReviewStatus = "skipped"
	PRReviewFailed   TrackedPRReviewStatus = "failed"
)

// validTrackedPRReviewStatus reports whether the status is
// one of the five the schema allows.
func validTrackedPRReviewStatus(s TrackedPRReviewStatus) bool {
	switch s {
	case PRReviewNone, PRReviewInFlight, PRReviewReviewed, PRReviewSkipped, PRReviewFailed:
		return true
	}
	return false
}

// ValidTrackedPRReviewStatus is the exported mirror of
// validTrackedPRReviewStatus. The BOOP-274c PR feed
// handler uses it to short-circuit a 400 on an invalid
// status before the store round-trip.
func ValidTrackedPRReviewStatus(s TrackedPRReviewStatus) bool {
	return validTrackedPRReviewStatus(s)
}

// TrackedPR is one row of tracked_prs. AuthorLogin /
// AuthorUserID / HeadSHA / BaseSHA / Title carry "" or 0
// when the webhook payload did not supply them; the upsert
// overwrites them on the next sighting rather than
// preserving stale values.
//
// TriggeredByUserID / TriggeredLogin (BOOP-274) carry the
// GitHub user id / login of the user who triggered the
// most recent review on this PR. The webhook path stamps
// them on every successful submitJob; the BOOP-274c
// on-demand review POST stamps them on every accept. The
// "triggered_by" filter on the tenant runs list joins
// against triggered_by_user_id.
type TrackedPR struct {
	TenantID          string                `json:"tenant_id"`
	Owner             string                `json:"owner"`
	Repo              string                `json:"repo"`
	PRNumber          int                   `json:"pr_number"`
	HeadSHA           string                `json:"head_sha,omitempty"`
	BaseSHA           string                `json:"base_sha,omitempty"`
	AuthorLogin       string                `json:"author_login,omitempty"`
	AuthorUserID      int64                 `json:"author_user_id,omitempty"`
	Title             string                `json:"title,omitempty"`
	State             TrackedPRState        `json:"state"`
	LastSeenAt        time.Time             `json:"last_seen_at"`
	LastReviewRunID   string                `json:"last_review_run_id,omitempty"`
	ReviewStatus      TrackedPRReviewStatus `json:"review_status"`
	TriggeredByUserID int64                 `json:"triggered_by_user_id,omitempty"`
	TriggeredByLogin  string                `json:"triggered_by_login,omitempty"`
}

// TrackedPRFilter is the ListTrackedPRs filter set. The
// tenant UI's feed passes repo / ReviewStatus / From / To;
// the "mine" toggle is AuthorUserID (zero = everyone);
// the "triggered_by" toggle is TriggeredByUserID (zero =
// no filter). BOOP-274 adds the triggered_by column on
// the tracked_prs table.
type TrackedPRFilter struct {
	Repo              string
	AuthorUserID      int64
	ReviewStatus      TrackedPRReviewStatus
	TriggeredByUserID int64
	From              time.Time
	To                time.Time
}

// UpsertTrackedPR writes the row keyed by the natural
// (tenant_id, owner, repo, pr_number) key. On conflict the
// descriptive columns are overwritten and last_seen_at is
// stamped (the caller-supplied value wins when set; the
// webhook path leaves it zero and gets "now"). The review
// columns are deliberately NOT touched — they belong to
// MarkPRReviewStatus. The triggered_by_* columns (v15,
// BOOP-274) are written only on insert; an empty value
// from the caller preserves the prior row's columns (a
// re-seen PR after the initial trigger should not lose
// its attribution).
func (s *Store) UpsertTrackedPR(ctx context.Context, p TrackedPR) (TrackedPR, error) {
	if p.TenantID == "" || p.Owner == "" || p.Repo == "" {
		return TrackedPR{}, errors.New("store: UpsertTrackedPR: empty key")
	}
	if p.PRNumber <= 0 {
		return TrackedPR{}, fmt.Errorf("store: UpsertTrackedPR: invalid pr_number %d", p.PRNumber)
	}
	if !validTrackedPRState(p.State) {
		return TrackedPR{}, fmt.Errorf("store: UpsertTrackedPR: invalid state %q", p.State)
	}
	lastSeen := p.LastSeenAt
	if lastSeen.IsZero() {
		lastSeen = time.Now().UTC()
	}
	lastSeenStr := lastSeen.UTC().Format(time.RFC3339Nano)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO tracked_prs (
			tenant_id, owner, repo, pr_number,
			head_sha, base_sha, author_login, author_user_id,
			title, state, last_seen_at,
			triggered_by_user_id, triggered_by_login
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(tenant_id, owner, repo, pr_number) DO UPDATE SET
			head_sha       = excluded.head_sha,
			base_sha       = excluded.base_sha,
			author_login   = excluded.author_login,
			author_user_id = excluded.author_user_id,
			title          = excluded.title,
			state          = excluded.state,
			last_seen_at   = excluded.last_seen_at
	`,
		p.TenantID, p.Owner, p.Repo, p.PRNumber,
		nullString(p.HeadSHA), nullString(p.BaseSHA),
		nullString(p.AuthorLogin), nullInt64Ptr(zeroToNil(p.AuthorUserID)),
		nullString(p.Title), string(p.State), lastSeenStr,
		nullInt64Ptr(zeroToNil(p.TriggeredByUserID)), nullString(p.TriggeredByLogin),
	)
	if err != nil {
		return TrackedPR{}, fmt.Errorf("store: upsert tracked_pr: %w", err)
	}
	return s.GetTrackedPR(ctx, p.TenantID, p.Owner, p.Repo, p.PRNumber)
}

// zeroToNil maps an unknown author id (0) to a nil pointer
// so the column stores NULL rather than a bogus 0.
func zeroToNil(id int64) *int64 {
	if id == 0 {
		return nil
	}
	return &id
}

// GetTrackedPR returns the row, or ErrUnknownTrackedPR.
func (s *Store) GetTrackedPR(ctx context.Context, tenantID, owner, repo string, prNumber int) (TrackedPR, error) {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 {
		return TrackedPR{}, ErrUnknownTrackedPR
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT tenant_id, owner, repo, pr_number,
			COALESCE(head_sha, ''), COALESCE(base_sha, ''),
			COALESCE(author_login, ''), COALESCE(author_user_id, 0),
			COALESCE(title, ''), state, last_seen_at,
			COALESCE(last_review_run_id, ''), review_status,
			COALESCE(triggered_by_user_id, 0), COALESCE(triggered_by_login, '')
		FROM tracked_prs
		WHERE tenant_id = ? AND owner = ? AND repo = ? AND pr_number = ?
	`, tenantID, owner, repo, prNumber)
	return scanTrackedPR(row)
}

// scanTrackedPR reads one row from a positioned scanner.
func scanTrackedPR(row rowScanner) (TrackedPR, error) {
	var (
		p                TrackedPR
		seen             string
		lastRunRun       sql.NullString
		triggeredByLogin sql.NullString
	)
	if err := row.Scan(
		&p.TenantID, &p.Owner, &p.Repo, &p.PRNumber,
		&p.HeadSHA, &p.BaseSHA, &p.AuthorLogin, &p.AuthorUserID,
		&p.Title, &p.State, &seen, &lastRunRun, &p.ReviewStatus,
		&p.TriggeredByUserID, &triggeredByLogin,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TrackedPR{}, ErrUnknownTrackedPR
		}
		return TrackedPR{}, fmt.Errorf("store: scan tracked_pr: %w", err)
	}
	if t, err := time.Parse(time.RFC3339Nano, seen); err == nil {
		p.LastSeenAt = t
	} else {
		return TrackedPR{}, fmt.Errorf("store: parse tracked_pr last_seen_at: %w", err)
	}
	p.LastReviewRunID = lastRunRun.String
	p.TriggeredByLogin = triggeredByLogin.String
	if !validTrackedPRState(p.State) {
		return TrackedPR{}, fmt.Errorf("store: scan tracked_pr: unknown state %q", p.State)
	}
	return p, nil
}

// MarkPRReviewStatus transitions a PR's review state and
// re-points last_review_run_id (empty runID clears it —
// a review that never became a Job has none). The PR row
// must exist: the status pipeline never creates rows, so a
// missing row is the ErrUnknownTrackedPR signal that the
// webhook upsert did not run for this PR.
func (s *Store) MarkPRReviewStatus(ctx context.Context, tenantID, owner, repo string, prNumber int, status TrackedPRReviewStatus, runID string) error {
	if !validTrackedPRReviewStatus(status) {
		return fmt.Errorf("store: MarkPRReviewStatus: invalid status %q", status)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tracked_prs
		SET review_status = ?, last_review_run_id = ?
		WHERE tenant_id = ? AND owner = ? AND repo = ? AND pr_number = ?
	`, string(status), nullString(runID), tenantID, owner, repo, prNumber)
	if err != nil {
		return fmt.Errorf("store: mark pr review status: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return fmt.Errorf("store: mark pr review status rows: %w", err)
	} else if n == 0 {
		return ErrUnknownTrackedPR
	}
	return nil
}

// MarkPRReviewStatusByRun is the reconciler's completion
// path: find the PR by the run it went in-flight under and
// write the terminal status. Returns the rows written (0 =
// the run never anchored a tracked PR, or a newer review
// already re-pointed last_review_run_id — both are the
// no-op answer, not errors).
func (s *Store) MarkPRReviewStatusByRun(ctx context.Context, runID string, status TrackedPRReviewStatus) (int64, error) {
	if runID == "" {
		return 0, errors.New("store: MarkPRReviewStatusByRun: empty run id")
	}
	if !validTrackedPRReviewStatus(status) {
		return 0, fmt.Errorf("store: MarkPRReviewStatusByRun: invalid status %q", status)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tracked_prs
		SET review_status = ?
		WHERE last_review_run_id = ?
	`, string(status), runID)
	if err != nil {
		return 0, fmt.Errorf("store: mark pr review status by run: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: mark pr review status by run rows: %w", err)
	}
	return n, nil
}

// MarkPRTriggeredBy stamps the (user_id, login) pair that
// triggered the most recent review on this PR. Called from
// the BOOP-274c on-demand review POST and from the
// webhook's submitJob path (issue_comment sender on
// @BoopPr review, PR author on the pull_request that
// opened the PR). The PR row must exist (the upsert ran
// first); a missing row is ErrUnknownTrackedPR so the
// caller can decide whether to retry on a fresh
// webhook-driven upsert or surface the error.
//
// A zero userID clears the columns (the BOOP-274c POST
// might be anonymous if the GitHub OAuth flow lands the
// sender without a verified id; treating that as "no
// attribution" is the right shape for the dashboard's
// "Triggered by @user" cell).
func (s *Store) MarkPRTriggeredBy(ctx context.Context, tenantID, owner, repo string, prNumber int, userID int64, login string) error {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 {
		return ErrUnknownTrackedPR
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tracked_prs
		SET triggered_by_user_id = ?, triggered_by_login = ?
		WHERE tenant_id = ? AND owner = ? AND repo = ? AND pr_number = ?
	`, nullInt64Ptr(zeroToNil(userID)), nullString(login), tenantID, owner, repo, prNumber)
	if err != nil {
		return fmt.Errorf("store: mark pr triggered by: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: mark pr triggered by rows: %w", err)
	}
	if n == 0 {
		return ErrUnknownTrackedPR
	}
	return nil
}

// ListTrackedPRs returns the tenant's tracked PRs,
// newest-first by (last_seen_at, pr_number), keyset-paginated
// with the same opaque cursor contract as the runs list.
// limit clamps to 1..200 (default 50); next_cursor is empty
// when the page was the last one.
func (s *Store) ListTrackedPRs(ctx context.Context, tenantID string, f TrackedPRFilter, cursor string, limit int) ([]TrackedPR, string, error) {
	if tenantID == "" {
		return nil, "", errors.New("store: ListTrackedPRs: empty tenant id")
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	conds := []string{"tenant_id = ?"}
	args := []any{tenantID}
	if f.Repo != "" {
		conds = append(conds, "repo = ?")
		args = append(args, f.Repo)
	}
	if f.AuthorUserID != 0 {
		conds = append(conds, "author_user_id = ?")
		args = append(args, f.AuthorUserID)
	}
	// BOOP-274: the "triggered_by" filter joins on
	// triggered_by_user_id. The handler maps the
	// JWT subject through this filter so the
	// dashboard's "runs I asked for" view is a
	// single-store call. Zero value means no filter.
	if f.TriggeredByUserID != 0 {
		conds = append(conds, "triggered_by_user_id = ?")
		args = append(args, f.TriggeredByUserID)
	}
	if f.ReviewStatus != "" {
		if !validTrackedPRReviewStatus(f.ReviewStatus) {
			return nil, "", fmt.Errorf("store: ListTrackedPRs: invalid review_status %q", f.ReviewStatus)
		}
		conds = append(conds, "review_status = ?")
		args = append(args, string(f.ReviewStatus))
	}
	if !f.From.IsZero() {
		conds = append(conds, "last_seen_at >= ?")
		args = append(args, f.From.UTC().Format(time.RFC3339Nano))
	}
	if !f.To.IsZero() {
		conds = append(conds, "last_seen_at <= ?")
		args = append(args, f.To.UTC().Format(time.RFC3339Nano))
	}
	if cursor != "" {
		seen, prStr, ok := decodeCursor(cursor)
		if !ok {
			return nil, "", errors.New("store: malformed tracked_pr cursor")
		}
		pr, err := strconv.Atoi(prStr)
		if err != nil {
			return nil, "", errors.New("store: malformed tracked_pr cursor")
		}
		seenStr := seen.UTC().Format(time.RFC3339Nano)
		conds = append(conds, "(last_seen_at < ? OR (last_seen_at = ? AND pr_number < ?))")
		args = append(args, seenStr, seenStr, pr)
	}
	args = append(args, limit+1)
	rows, err := s.db.QueryContext(ctx, `
		SELECT tenant_id, owner, repo, pr_number,
			COALESCE(head_sha, ''), COALESCE(base_sha, ''),
			COALESCE(author_login, ''), COALESCE(author_user_id, 0),
			COALESCE(title, ''), state, last_seen_at,
			COALESCE(last_review_run_id, ''), review_status,
			COALESCE(triggered_by_user_id, 0), COALESCE(triggered_by_login, '')
		FROM tracked_prs
		WHERE `+strings.Join(conds, " AND ")+`
		ORDER BY last_seen_at DESC, pr_number DESC
		LIMIT ?
	`, args...)
	if err != nil {
		return nil, "", fmt.Errorf("store: list tracked_prs: %w", err)
	}
	defer rows.Close()
	var out []TrackedPR
	for rows.Next() {
		p, err := scanTrackedPR(rows)
		if err != nil {
			return nil, "", err
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, "", fmt.Errorf("store: list tracked_prs rows: %w", err)
	}
	next := ""
	if len(out) > limit {
		last := out[limit-1]
		next = encodeCursor(last.LastSeenAt, strconv.Itoa(last.PRNumber))
		out = out[:limit]
	}
	return out, next, nil
}
