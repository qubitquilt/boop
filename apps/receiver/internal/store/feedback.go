package store

// BOOP-271: the review-feedback store. One row per feedback
// event on a run, optionally linked to the findings the
// event is about (by findings.pk, validated at write —
// SQLite cannot express an element-level FK into a JSON
// array). The rollup is the lens-tuning dataset: feedback
// events attributed to lenses through their linked findings,
// counted per category.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// FeedbackCategory is the closed set the UI offers on the
// feedback form. Mirrors the migration's CHECK constraint —
// a new category is a migration + a constant here, not a
// free-form string.
type FeedbackCategory string

const (
	FeedbackWrong    FeedbackCategory = "wrong"
	FeedbackNoisy    FeedbackCategory = "noisy"
	FeedbackMissed   FeedbackCategory = "missed"
	FeedbackOutdated FeedbackCategory = "outdated"
	FeedbackOther    FeedbackCategory = "other"
)

// validFeedbackCategory reports whether the category is one
// of the five the schema allows.
func validFeedbackCategory(c FeedbackCategory) bool {
	switch c {
	case FeedbackWrong, FeedbackNoisy, FeedbackMissed, FeedbackOutdated, FeedbackOther:
		return true
	}
	return false
}

// ReviewFeedback is one row of review_feedback. Comment is
// "" when the author left none; FindingPKs is nil when the
// feedback is about the run as a whole rather than specific
// findings.
type ReviewFeedback struct {
	ID                string           `json:"id"`
	RunID             string           `json:"run_id"`
	TenantID          string           `json:"tenant_id"`
	SubmittedByUserID int64            `json:"submitted_by_user_id"`
	Rating            int              `json:"rating"`
	Category          FeedbackCategory `json:"category"`
	Comment           string           `json:"comment,omitempty"`
	FindingPKs        []int64          `json:"finding_pks,omitempty"`
	CreatedAt         time.Time        `json:"created_at"`
}

// ReviewFeedbackFilter is the ListFeedbackByUser cursor
// page. Cursor is the opaque keyset token a previous page
// returned (same encode/decode contract as the runs list).
type ReviewFeedbackFilter struct {
	UserID int64
	Cursor string
	Limit  int
}

// encodeFindingPKs marshals the linked-pk array, or returns
// "" (SQL NULL) when the feedback links nothing.
func encodeFindingPKs(pks []int64) (string, error) {
	if len(pks) == 0 {
		return "", nil
	}
	b, err := json.Marshal(pks)
	if err != nil {
		return "", fmt.Errorf("store: encode finding_pks: %w", err)
	}
	return string(b), nil
}

// decodeFindingPKs reads the linked-pk column: SQL NULL is
// nil (no links), an empty array is an empty non-nil slice.
func decodeFindingPKs(raw sql.NullString) ([]int64, error) {
	if !raw.Valid || raw.String == "" {
		return nil, nil
	}
	var out []int64
	if err := json.Unmarshal([]byte(raw.String), &out); err != nil {
		return nil, fmt.Errorf("store: decode finding_pks: %w", err)
	}
	return out, nil
}

// validateFindingPKsExist checks every referenced pk against
// the findings table — the by-index FK the schema cannot
// express. A dangling reference would silently deflate the
// rollup (the json_each join drops it), so the write refuses.
func (s *Store) validateFindingPKsExist(ctx context.Context, pks []int64) error {
	if len(pks) == 0 {
		return nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(pks)), ",")
	args := make([]any, len(pks))
	for i, pk := range pks {
		args[i] = pk
	}
	var found int
	if err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM findings WHERE pk IN (`+placeholders+`)`, args...,
	).Scan(&found); err != nil {
		return fmt.Errorf("store: validate finding pks: %w", err)
	}
	if found != len(pks) {
		return fmt.Errorf("store: record feedback: %d of %d finding pks do not exist", len(pks)-found, len(pks))
	}
	return nil
}

// validateFindingPKsInRun is the run-scoped sibling of
// validateFindingPKsExist. It is the load-bearing check
// the BOOP-274b feedback endpoint needs: a tenant
// member's feedback must not cite a finding_pks that
// belongs to a different tenant's run, and a stray
// tenant-id check is not enough (the findings table
// is global). The run_id scope is the additional
// gate. pks that exist in the global findings table
// but on a different run are rejected with the same
// "N of M do not exist" error so the handler can
// render a 422 without leaking tenant data.
func (s *Store) validateFindingPKsInRun(ctx context.Context, runID string, pks []int64) error {
	if len(pks) == 0 {
		return nil
	}
	if runID == "" {
		return errors.New("store: validateFindingPKsInRun: empty run_id")
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(pks)), ",")
	args := make([]any, len(pks)+1)
	for i, pk := range pks {
		args[i] = pk
	}
	args[len(pks)] = runID
	var found int
	if err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM findings WHERE pk IN (`+placeholders+`) AND run_id = ?`, args...,
	).Scan(&found); err != nil {
		return fmt.Errorf("store: validate finding pks in run: %w", err)
	}
	if found != len(pks) {
		return fmt.Errorf("store: record feedback: %d of %d finding pks do not exist on run %s", len(pks)-found, len(pks), runID)
	}
	return nil
}

const reviewFeedbackColumns = `
	id, run_id, tenant_id, submitted_by_user_id, rating,
	category, COALESCE(comment, ''), finding_pks, created_at
`

// scanReviewFeedback reads one feedback row from a
// positioned cursor. rowScanner (the runs package's
// interface over *sql.Row / *sql.Rows) keeps one scan
// function working for both shapes.
func scanReviewFeedback(rows rowScanner) (ReviewFeedback, error) {
	var (
		f         ReviewFeedback
		category  string
		pks       sql.NullString
		createdAt string
	)
	if err := rows.Scan(
		&f.ID, &f.RunID, &f.TenantID, &f.SubmittedByUserID, &f.Rating,
		&category, &f.Comment, &pks, &createdAt,
	); err != nil {
		return ReviewFeedback{}, err
	}
	if !validFeedbackCategory(FeedbackCategory(category)) {
		return ReviewFeedback{}, fmt.Errorf("store: scan feedback: unknown category %q", category)
	}
	f.Category = FeedbackCategory(category)
	var err error
	if f.FindingPKs, err = decodeFindingPKs(pks); err != nil {
		return ReviewFeedback{}, err
	}
	if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		f.CreatedAt = t
	} else {
		return ReviewFeedback{}, fmt.Errorf("store: scan feedback: parse created_at: %w", err)
	}
	return f, nil
}

// ErrFeedbackInvalidInput is returned by RecordFeedback
// when the inputs are well-formed but a schema
// constraint fails (rating out of range, unknown
// category, finding_pks reference rows the table
// does not have). The handler maps this to 422;
// other store errors (sql failures) map to 500.
var ErrFeedbackInvalidInput = errors.New("store: invalid feedback input")

// RecordFeedback inserts one feedback event. The store mints
// the id (UUIDv4) and stamps created_at — the client never
// contributes identity or time. The run and tenant must
// exist (FK), the rating must be 1..5, the category one of
// the five, and every linked finding pk must exist.
func (s *Store) RecordFeedback(ctx context.Context, f ReviewFeedback) (ReviewFeedback, error) {
	if f.RunID == "" {
		return ReviewFeedback{}, fmt.Errorf("%w: empty run_id", ErrFeedbackInvalidInput)
	}
	if f.TenantID == "" {
		return ReviewFeedback{}, fmt.Errorf("%w: empty tenant_id", ErrFeedbackInvalidInput)
	}
	if f.SubmittedByUserID == 0 {
		return ReviewFeedback{}, fmt.Errorf("%w: zero submitted_by_user_id", ErrFeedbackInvalidInput)
	}
	if f.Rating < 1 || f.Rating > 5 {
		return ReviewFeedback{}, fmt.Errorf("%w: rating %d outside 1..5", ErrFeedbackInvalidInput, f.Rating)
	}
	if !validFeedbackCategory(f.Category) {
		return ReviewFeedback{}, fmt.Errorf("%w: unknown category %q", ErrFeedbackInvalidInput, f.Category)
	}
	if err := s.validateFindingPKsInRun(ctx, f.RunID, f.FindingPKs); err != nil {
		return ReviewFeedback{}, fmt.Errorf("%w: %v", ErrFeedbackInvalidInput, err)
	}
	id := uuid.NewString()
	pks, err := encodeFindingPKs(f.FindingPKs)
	if err != nil {
		return ReviewFeedback{}, err
	}
	createdAt := time.Now().UTC()
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO review_feedback (
			id, run_id, tenant_id, submitted_by_user_id, rating,
			category, comment, finding_pks, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		id, f.RunID, f.TenantID, f.SubmittedByUserID, f.Rating,
		string(f.Category), nullString(f.Comment), nullString(pks),
		createdAt.Format(time.RFC3339Nano),
	); err != nil {
		return ReviewFeedback{}, fmt.Errorf("store: record feedback: %w", err)
	}
	f.ID = id
	f.CreatedAt = createdAt
	return f, nil
}

// ListFeedbackForRun returns the run's feedback events,
// newest first. The run detail page's feedback tab renders
// this.
func (s *Store) ListFeedbackForRun(ctx context.Context, runID string) ([]ReviewFeedback, error) {
	if runID == "" {
		return nil, errors.New("store: ListFeedbackForRun: empty run_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+reviewFeedbackColumns+`
		FROM review_feedback
		WHERE run_id = ?
		ORDER BY created_at DESC, id DESC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list feedback for run: %w", err)
	}
	defer rows.Close()
	var out []ReviewFeedback
	for rows.Next() {
		f, err := scanReviewFeedback(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list feedback for run rows: %w", err)
	}
	return out, nil
}

// ListFeedbackByUser returns one user's feedback history,
// newest first, keyset-paginated on (created_at, id) with
// the same opaque cursor the runs list uses. The moderation
// / "my reports" view.
func (s *Store) ListFeedbackByUser(ctx context.Context, filter ReviewFeedbackFilter) ([]ReviewFeedback, string, error) {
	if filter.UserID == 0 {
		return nil, "", errors.New("store: ListFeedbackByUser: zero user id")
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	var (
		conds = []string{"submitted_by_user_id = ?"}
		args  = []any{filter.UserID}
	)
	if filter.Cursor != "" {
		cs, id, ok := decodeCursor(filter.Cursor)
		if !ok {
			return nil, "", errors.New("store: malformed feedback cursor")
		}
		csStr := cs.UTC().Format(time.RFC3339Nano)
		conds = append(conds, "(created_at < ? OR (created_at = ? AND id < ?))")
		args = append(args, csStr, csStr, id)
	}
	args = append(args, limit+1)
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+reviewFeedbackColumns+`
		FROM review_feedback
		WHERE `+strings.Join(conds, " AND ")+`
		ORDER BY created_at DESC, id DESC
		LIMIT ?
	`, args...)
	if err != nil {
		return nil, "", fmt.Errorf("store: list feedback by user: %w", err)
	}
	defer rows.Close()
	var out []ReviewFeedback
	for rows.Next() {
		f, err := scanReviewFeedback(rows)
		if err != nil {
			return nil, "", err
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, "", fmt.Errorf("store: list feedback by user rows: %w", err)
	}
	next := ""
	if len(out) > limit {
		last := out[limit-1]
		next = encodeCursor(last.CreatedAt, last.ID)
		out = out[:limit]
	}
	return out, next, nil
}

// FeedbackLensRollup is one lens's feedback counts over a
// window: the dataset lens tuning reads. Total counts every
// linked feedback event once per lens (an event linking two
// findings of the same lens counts once; an event spanning
// two lenses contributes to both). Feedback with no linked
// findings is run-level signal and has no lens attribution —
// it stays out of this rollup.
type FeedbackLensRollup struct {
	Lens          string `json:"lens"`
	WrongCount    int64  `json:"wrong_count"`
	NoisyCount    int64  `json:"noisy_count"`
	MissedCount   int64  `json:"missed_count"`
	OutdatedCount int64  `json:"outdated_count"`
	OtherCount    int64  `json:"other_count"`
	Total         int64  `json:"total"`
}

// FeedbackRollupByLens counts feedback per lens + category
// over the window, through the finding links
// (json_each over finding_pks joined back to findings.lens).
// Ordered by total descending — the worst-liked lens first.
func (s *Store) FeedbackRollupByLens(ctx context.Context, tenantID string, since time.Time) ([]FeedbackLensRollup, error) {
	if tenantID == "" {
		return nil, errors.New("store: FeedbackRollupByLens: empty tenant id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT f.lens,
			COUNT(DISTINCT CASE WHEN rf.category = 'wrong'    THEN rf.id END) AS wrong_count,
			COUNT(DISTINCT CASE WHEN rf.category = 'noisy'    THEN rf.id END) AS noisy_count,
			COUNT(DISTINCT CASE WHEN rf.category = 'missed'   THEN rf.id END) AS missed_count,
			COUNT(DISTINCT CASE WHEN rf.category = 'outdated' THEN rf.id END) AS outdated_count,
			COUNT(DISTINCT CASE WHEN rf.category = 'other'    THEN rf.id END) AS other_count,
			COUNT(DISTINCT rf.id) AS total
		FROM review_feedback rf
		JOIN json_each(rf.finding_pks) je ON 1
		JOIN findings f ON f.pk = CAST(je.value AS INTEGER)
		WHERE rf.tenant_id = ? AND rf.created_at >= ?
		GROUP BY f.lens
		ORDER BY total DESC, f.lens ASC
	`, tenantID, since.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: feedback rollup by lens: %w", err)
	}
	defer rows.Close()
	var out []FeedbackLensRollup
	for rows.Next() {
		var r FeedbackLensRollup
		if err := rows.Scan(
			&r.Lens, &r.WrongCount, &r.NoisyCount, &r.MissedCount,
			&r.OutdatedCount, &r.OtherCount, &r.Total,
		); err != nil {
			return nil, fmt.Errorf("store: scan feedback rollup: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: feedback rollup rows: %w", err)
	}
	return out, nil
}
