package store

// BOOP-272: the PR store (promoted from `prs` by
// BOOP-370). One row per PR the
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
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"
)

// ErrUnknownPR is the sentinel GetPR returns
// when no row matches, and MarkPRReviewStatus when the
// status transition has no row to land on (the PR webhook
// that would have created it never arrived).
var ErrUnknownPR = errors.New("store: unknown pr")

// PRState is the PR's lifecycle on GitHub, mapped
// from the webhook payload's (action, merged) pair.
type PRState string

const (
	PRStateOpen   PRState = "open"
	PRStateClosed PRState = "closed"
	PRStateMerged PRState = "merged"
)

// validPRState reports whether the state is one of
// the three the schema allows.
func validPRState(s PRState) bool {
	switch s {
	case PRStateOpen, PRStateClosed, PRStateMerged:
		return true
	}
	return false
}

// PRReviewStatus is the review pipeline's state for
// the PR. Owned by MarkPRReviewStatus; `none` is the
// default for a PR that has never been reviewed, `skipped`
// the answer for a review request that never became a Job.
type PRReviewStatus string

const (
	PRReviewNone     PRReviewStatus = "none"
	PRReviewInFlight PRReviewStatus = "in_flight"
	PRReviewReviewed PRReviewStatus = "reviewed"
	PRReviewSkipped  PRReviewStatus = "skipped"
	PRReviewFailed   PRReviewStatus = "failed"
)

// validPRReviewStatus reports whether the status is
// one of the five the schema allows.
func validPRReviewStatus(s PRReviewStatus) bool {
	switch s {
	case PRReviewNone, PRReviewInFlight, PRReviewReviewed, PRReviewSkipped, PRReviewFailed:
		return true
	}
	return false
}

// ValidPRReviewStatus is the exported mirror of
// validPRReviewStatus. The BOOP-274c PR feed
// handler uses it to short-circuit a 400 on an invalid
// status before the store round-trip.
func ValidPRReviewStatus(s PRReviewStatus) bool {
	return validPRReviewStatus(s)
}

// PR is one row of prs. AuthorLogin /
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
//
// The BOOP-370 columns (Body through FirstReviewedAt) are
// the GitHub facts a PR detail header reads. They are
// populated by a live fetch (StampPRGitHubFacts), never by
// the webhook upsert — a payload that lacks them must not
// clobber facts a previous fetch observed. Pointer / nil
// semantics: nil means "not fetched yet", not zero.
type PR struct {
	TenantID          string         `json:"tenant_id"`
	Owner             string         `json:"owner"`
	Repo              string         `json:"repo"`
	PRNumber          int            `json:"pr_number"`
	HeadSHA           string         `json:"head_sha,omitempty"`
	BaseSHA           string         `json:"base_sha,omitempty"`
	AuthorLogin       string         `json:"author_login,omitempty"`
	AuthorUserID      int64          `json:"author_user_id,omitempty"`
	Title             string         `json:"title,omitempty"`
	State             PRState        `json:"state"`
	LastSeenAt        time.Time      `json:"last_seen_at"`
	LastReviewRunID   string         `json:"last_review_run_id,omitempty"`
	ReviewStatus      PRReviewStatus `json:"review_status"`
	TriggeredByUserID int64          `json:"triggered_by_user_id,omitempty"`
	TriggeredByLogin  string         `json:"triggered_by_login,omitempty"`

	Body               string     `json:"body,omitempty"`
	Draft              *bool      `json:"draft,omitempty"`
	Mergeable          *bool      `json:"mergeable,omitempty"`
	MergeableState     string     `json:"mergeable_state,omitempty"`
	Additions          *int       `json:"additions,omitempty"`
	Deletions          *int       `json:"deletions,omitempty"`
	ChangedFiles       *int       `json:"changed_files,omitempty"`
	Commits            *int       `json:"commits,omitempty"`
	ReviewComments     *int       `json:"review_comments,omitempty"`
	Labels             []string   `json:"labels,omitempty"`
	RequestedReviewers []string   `json:"requested_reviewers,omitempty"`
	AuthorAssociation  string     `json:"author_association,omitempty"`
	MergedAt           *time.Time `json:"merged_at,omitempty"`
	ClosedAt           *time.Time `json:"closed_at,omitempty"`
	GitHubUpdatedAt    *time.Time `json:"github_updated_at,omitempty"`
	FirstReviewedAt    *time.Time `json:"first_reviewed_at,omitempty"`
}

// PRFilter is the ListPRs filter set. The
// tenant UI's feed passes repo / ReviewStatus / From / To;
// the "mine" toggle is AuthorUserID (zero = everyone);
// the "triggered_by" toggle is TriggeredByUserID (zero =
// no filter). BOOP-274 adds the triggered_by column on
// the prs table.
type PRFilter struct {
	Repo              string
	AuthorUserID      int64
	ReviewStatus      PRReviewStatus
	TriggeredByUserID int64
	From              time.Time
	To                time.Time
}

// UpsertPR writes the row keyed by the natural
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
func (s *Store) UpsertPR(ctx context.Context, p PR) (PR, error) {
	if p.TenantID == "" || p.Owner == "" || p.Repo == "" {
		return PR{}, errors.New("store: UpsertPR: empty key")
	}
	if p.PRNumber <= 0 {
		return PR{}, fmt.Errorf("store: UpsertPR: invalid pr_number %d", p.PRNumber)
	}
	if !validPRState(p.State) {
		return PR{}, fmt.Errorf("store: UpsertPR: invalid state %q", p.State)
	}
	lastSeen := p.LastSeenAt
	if lastSeen.IsZero() {
		lastSeen = time.Now().UTC()
	}
	lastSeenStr := lastSeen.UTC().Format(time.RFC3339Nano)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO prs (
			tenant_id, owner, repo, pr_number,
			head_sha, base_sha, author_login, author_user_id,
			title, state, last_seen_at,
			triggered_by_user_id, triggered_by_login
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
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
		return PR{}, fmt.Errorf("store: upsert pr: %w", err)
	}
	return s.GetPR(ctx, p.TenantID, p.Owner, p.Repo, p.PRNumber)
}

// zeroToNil maps an unknown author id (0) to a nil pointer
// so the column stores NULL rather than a bogus 0.
func zeroToNil(id int64) *int64 {
	if id == 0 {
		return nil
	}
	return &id
}

// prSelect is the shared projection for the one-row and list
// reads. The COALESCEs turn nullable columns into the struct's
// zero-value conventions; the BOOP-370 fact columns scan into
// pointers so NULL stays "not fetched yet".
const prSelect = `
		SELECT tenant_id, owner, repo, pr_number,
			COALESCE(head_sha, ''), COALESCE(base_sha, ''),
			COALESCE(author_login, ''), COALESCE(author_user_id, 0),
			COALESCE(title, ''), state, last_seen_at,
			COALESCE(last_review_run_id, ''), review_status,
			COALESCE(triggered_by_user_id, 0), COALESCE(triggered_by_login, ''),
			COALESCE(body, ''), draft, mergeable,
			COALESCE(mergeable_state, ''),
			additions, deletions, changed_files, commits, review_comments,
			COALESCE(labels::text, '[]'), COALESCE(requested_reviewers::text, '[]'),
			COALESCE(author_association, ''),
			merged_at, closed_at, github_updated_at, first_reviewed_at
		FROM prs`

// GetPR returns the row, or ErrUnknownPR.
func (s *Store) GetPR(ctx context.Context, tenantID, owner, repo string, prNumber int) (PR, error) {
	if tenantID == "" || owner == "" || repo == "" || prNumber <= 0 {
		return PR{}, ErrUnknownPR
	}
	row := s.db.QueryRowContext(ctx, prSelect+`
		WHERE tenant_id = $1 AND owner = $2 AND repo = $3 AND pr_number = $4
	`, tenantID, owner, repo, prNumber)
	return scanPR(row)
}

// scanPR reads one row from a positioned scanner.
func scanPR(row rowScanner) (PR, error) {
	var (
		p          PR
		seen       string
		lastRunRun sql.NullString
		triggered  sql.NullString
		labels     sql.NullString
		reviewers  sql.NullString
	)
	if err := row.Scan(
		&p.TenantID, &p.Owner, &p.Repo, &p.PRNumber,
		&p.HeadSHA, &p.BaseSHA, &p.AuthorLogin, &p.AuthorUserID,
		&p.Title, &p.State, &seen, &lastRunRun, &p.ReviewStatus,
		&p.TriggeredByUserID, &triggered,
		&p.Body, &p.Draft, &p.Mergeable,
		&p.MergeableState,
		&p.Additions, &p.Deletions, &p.ChangedFiles, &p.Commits, &p.ReviewComments,
		&labels, &reviewers,
		&p.AuthorAssociation,
		&p.MergedAt, &p.ClosedAt, &p.GitHubUpdatedAt, &p.FirstReviewedAt,
	); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return PR{}, ErrUnknownPR
		}
		return PR{}, fmt.Errorf("store: scan pr: %w", err)
	}
	if t, err := time.Parse(time.RFC3339Nano, seen); err == nil {
		p.LastSeenAt = t
	} else {
		return PR{}, fmt.Errorf("store: parse pr last_seen_at: %w", err)
	}
	p.LastReviewRunID = lastRunRun.String
	p.TriggeredByLogin = triggered.String
	p.Labels = decodeStringArray(labels)
	p.RequestedReviewers = decodeStringArray(reviewers)
	if !validPRState(p.State) {
		return PR{}, fmt.Errorf("store: scan pr: unknown state %q", p.State)
	}
	return p, nil
}

// decodeStringArray reads a jsonb string-array column
// (labels, requested_reviewers) into a nil-when-NULL slice;
// an empty array is a non-nil empty slice — a fetched fact
// ("no labels"), not absence.
func decodeStringArray(raw sql.NullString) []string {
	if !raw.Valid || raw.String == "" {
		return nil
	}
	var out []string
	if err := json.Unmarshal([]byte(raw.String), &out); err != nil {
		return nil
	}
	if out == nil {
		out = []string{}
	}
	return out
}

// MarkPRReviewStatus transitions a PR's review state and
// re-points last_review_run_id (empty runID clears it —
// a review that never became a Job has none). The PR row
// must exist: the status pipeline never creates rows, so a
// missing row is the ErrUnknownPR signal that the
// webhook upsert did not run for this PR.
//
// The first transition to `reviewed` stamps first_reviewed_at
// (BOOP-370) — the one-time fact the detail header renders,
// owned by the review pipeline like review_status itself.
func (s *Store) MarkPRReviewStatus(ctx context.Context, tenantID, owner, repo string, prNumber int, status PRReviewStatus, runID string) error {
	if !validPRReviewStatus(status) {
		return fmt.Errorf("store: MarkPRReviewStatus: invalid status %q", status)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE prs
		SET review_status = $1, last_review_run_id = $2,
			first_reviewed_at = CASE WHEN $3 = 'reviewed' AND first_reviewed_at IS NULL
				THEN now() ELSE first_reviewed_at END
		WHERE tenant_id = $4 AND owner = $5 AND repo = $6 AND pr_number = $7
	`, string(status), nullString(runID), string(status), tenantID, owner, repo, prNumber)
	if err != nil {
		return fmt.Errorf("store: mark pr review status: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return fmt.Errorf("store: mark pr review status rows: %w", err)
	} else if n == 0 {
		return ErrUnknownPR
	}
	return nil
}

// MarkPRReviewStatusByRun is the reconciler's completion
// path: find the PR by the run it went in-flight under and
// write the terminal status. Returns the rows written (0 =
// the run never anchored a tracked PR, or a newer review
// already re-pointed last_review_run_id — both are the
// no-op answer, not errors).
func (s *Store) MarkPRReviewStatusByRun(ctx context.Context, runID string, status PRReviewStatus) (int64, error) {
	if runID == "" {
		return 0, errors.New("store: MarkPRReviewStatusByRun: empty run id")
	}
	if !validPRReviewStatus(status) {
		return 0, fmt.Errorf("store: MarkPRReviewStatusByRun: invalid status %q", status)
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE prs
		SET review_status = $1,
			first_reviewed_at = CASE WHEN $1 = 'reviewed' AND first_reviewed_at IS NULL
				THEN now() ELSE first_reviewed_at END
		WHERE last_review_run_id = $2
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
// first); a missing row is ErrUnknownPR so the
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
		return ErrUnknownPR
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE prs
		SET triggered_by_user_id = $1, triggered_by_login = $2
		WHERE tenant_id = $3 AND owner = $4 AND repo = $5 AND pr_number = $6
	`, nullInt64Ptr(zeroToNil(userID)), nullString(login), tenantID, owner, repo, prNumber)
	if err != nil {
		return fmt.Errorf("store: mark pr triggered by: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("store: mark pr triggered by rows: %w", err)
	}
	if n == 0 {
		return ErrUnknownPR
	}
	return nil
}

// ListPRs returns the tenant's tracked PRs,
// newest-first by (last_seen_at, pr_number), keyset-paginated
// with the same opaque cursor contract as the runs list.
// limit clamps to 1..200 (default 50); next_cursor is empty
// when the page was the last one.
func (s *Store) ListPRs(ctx context.Context, tenantID string, f PRFilter, cursor string, limit int) ([]PR, string, error) {
	if tenantID == "" {
		return nil, "", errors.New("store: ListPRs: empty tenant id")
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	// BOOP-290: the condBuilder renumbers the dynamic
	// filters' `?` markers into $N positionals.
	cb := newCondBuilder()
	cb.add("tenant_id = ?", tenantID)
	if f.Repo != "" {
		cb.add("repo = ?", f.Repo)
	}
	if f.AuthorUserID != 0 {
		cb.add("author_user_id = ?", f.AuthorUserID)
	}
	// BOOP-274: the "triggered_by" filter joins on
	// triggered_by_user_id. The handler maps the
	// JWT subject through this filter so the
	// dashboard's "runs I asked for" view is a
	// single-store call. Zero value means no filter.
	if f.TriggeredByUserID != 0 {
		cb.add("triggered_by_user_id = ?", f.TriggeredByUserID)
	}
	if f.ReviewStatus != "" {
		if !validPRReviewStatus(f.ReviewStatus) {
			return nil, "", fmt.Errorf("store: ListPRs: invalid review_status %q", f.ReviewStatus)
		}
		cb.add("review_status = ?", string(f.ReviewStatus))
	}
	if !f.From.IsZero() {
		cb.add("last_seen_at >= ?", f.From.UTC())
	}
	if !f.To.IsZero() {
		cb.add("last_seen_at <= ?", f.To.UTC())
	}
	if cursor != "" {
		seen, prStr, ok := decodeCursor(cursor)
		if !ok {
			return nil, "", errors.New("store: malformed pr cursor")
		}
		pr, err := strconv.Atoi(prStr)
		if err != nil {
			return nil, "", errors.New("store: malformed pr cursor")
		}
		cb.add("(last_seen_at < ? OR (last_seen_at = ? AND pr_number < ?))", seen.UTC(), seen.UTC(), pr)
	}
	limitPh := cb.arg(limit + 1)
	rows, err := s.db.QueryContext(ctx, prSelect+`
		WHERE `+cb.where()+`
		ORDER BY last_seen_at DESC, pr_number DESC
		LIMIT `+limitPh+`
	`, cb.argsSnapshot()...)
	if err != nil {
		return nil, "", fmt.Errorf("store: list prs: %w", err)
	}
	defer rows.Close()
	var out []PR
	for rows.Next() {
		p, err := scanPR(rows)
		if err != nil {
			return nil, "", err
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, "", fmt.Errorf("store: list prs rows: %w", err)
	}
	next := ""
	if len(out) > limit {
		last := out[limit-1]
		next = encodeCursor(last.LastSeenAt, strconv.Itoa(last.PRNumber))
		out = out[:limit]
	}
	return out, next, nil
}
