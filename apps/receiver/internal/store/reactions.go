package store

// Inbound reaction persistence.
//
// Schema lives in migrations.go (v7). The receiver gets a
// GitHub webhook for every reaction add/remove; we persist
// the add rows and use them to compute precision@k per
// lens (per the pilot's acceptance bar).

import (
	"errors"
	"context"
	"database/sql"
	"fmt"
	"time"
)

// Reaction is one row of the reactions table. The
// uniqueness constraint (comment_id, reactor_login,
// reaction_type) makes GitHub's idempotent reaction API
// safe — a re-delivery of the same reaction hit is an
// ON CONFLICT DO NOTHING no-op.
//
// FindingPK is the synthetic INTEGER PRIMARY KEY of the
// findings row this reaction targets. Nullable because a
// reaction can land on the top-level summary comment, where
// there is no associated finding row.
type Reaction struct {
	ID           int64     `json:"id"`
	FindingPK    *int64    `json:"finding_pk,omitempty"`
	CommentID    int64     `json:"comment_id"`
	ReactorLogin string    `json:"reactor_login"`
	ReactionType string    `json:"reaction_type"`
	ReceivedAt   time.Time `json:"received_at"`
}

// RecordReaction inserts a single reaction row. ON CONFLICT
// DO NOTHING makes re-deliveries safe. Returns the row's
// id (or the existing id on conflict).
func (s *Store) RecordReaction(ctx context.Context, r Reaction) (int64, error) {
	if r.CommentID == 0 {
		return 0, fmt.Errorf("store: RecordReaction: comment_id is required")
	}
	if r.ReactorLogin == "" {
		return 0, fmt.Errorf("store: RecordReaction: reactor_login is required")
	}
	if r.ReactionType == "" {
		return 0, fmt.Errorf("store: RecordReaction: reaction_type is required")
	}
	if r.ReceivedAt.IsZero() {
		r.ReceivedAt = time.Now().UTC()
	}
	// BOOP-290: RETURNING id replaces res.LastInsertId. A
	// conflict (same comment+reactor+type) inserts nothing
	// and returns no row — the existing id is not re-read;
	// the caller treats 0 as "already counted".
	var id int64
	err := s.db.QueryRowContext(ctx, `
		INSERT INTO reactions (finding_pk, comment_id, reactor_login, reaction_type, received_at)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT(comment_id, reactor_login, reaction_type) DO NOTHING
		RETURNING id
	`, r.FindingPK, r.CommentID, r.ReactorLogin, r.ReactionType, r.ReceivedAt.UTC().Format(time.RFC3339Nano)).Scan(&id)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return 0, nil
		}
		return 0, fmt.Errorf("store: insert reaction: %w", err)
	}
	return id, nil
}

// ReactionsForFinding returns all reactions for one
// finding (inline or summary). Useful for the dashboard's
// "findings with reactions" panel.
func (s *Store) ReactionsForFinding(ctx context.Context, findingPK int64) ([]Reaction, error) {
	return s.queryReactions(ctx, `WHERE finding_pk = $1`, findingPK)
}

// ReactionsForRun returns every reaction that landed on a
// run's findings. The pilot's precision@k calculation
// reads this; the dashboard's per-run page renders the
// 👍/👎 totals.
func (s *Store) ReactionsForRun(ctx context.Context, runID string) ([]Reaction, error) {
	return s.queryReactions(ctx, `
		WHERE finding_pk IN (
			SELECT pk FROM findings WHERE run_id = $1
		)
	`, runID)
}

func (s *Store) queryReactions(ctx context.Context, where string, args ...any) ([]Reaction, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, finding_pk, comment_id, reactor_login, reaction_type, received_at
		FROM reactions
		`+where+`
		ORDER BY received_at DESC
	`, args...)
	if err != nil {
		return nil, fmt.Errorf("store: query reactions: %w", err)
	}
	defer rows.Close()
	var out []Reaction
	for rows.Next() {
		var (
			r       Reaction
			finding sql.NullInt64
			recAt   string
		)
		if err := rows.Scan(&r.ID, &finding, &r.CommentID, &r.ReactorLogin, &r.ReactionType, &recAt); err != nil {
			return nil, fmt.Errorf("store: scan reaction: %w", err)
		}
		if finding.Valid {
			v := finding.Int64
			r.FindingPK = &v
		}
		if t, err := time.Parse(time.RFC3339Nano, recAt); err == nil {
			r.ReceivedAt = t
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: reactions rows: %w", err)
	}
	return out, nil
}

// ReactionRollup is one row of the dashboard's "By tier /
// reaction" leaderboard. Useful for computing precision@k
// per lens.
type ReactionRollup struct {
	Lens      string  `json:"lens"`
	Severity  string  `json:"severity"`
	Reactions int64   `json:"reactions"`
	Positive  int64   `json:"positive"`
	Negative  int64   `json:"negative"`
	Precision float64 `json:"precision"`
}

// ReactionRollupByLens returns the per-(lens, severity)
// reaction counts. positive = 👍 (GitHub +1), negative =
// 👎 (GitHub -1). Other reactions (eyes, hooray, heart,
// etc.) are counted in `reactions` but excluded from
// precision@k.
func (s *Store) ReactionRollupByLens(ctx context.Context, from, to time.Time) ([]ReactionRollup, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT
			COALESCE(NULLIF(f.lens, ''), '(unknown)') AS lens,
			f.severity AS severity,
			COUNT(r.id) AS reactions,
			COALESCE(SUM(CASE WHEN r.reaction_type = '+1' THEN 1 ELSE 0 END), 0) AS positive,
			COALESCE(SUM(CASE WHEN r.reaction_type = '-1' THEN 1 ELSE 0 END), 0) AS negative
		FROM findings f
		LEFT JOIN reactions r ON r.finding_pk = f.pk
		JOIN runs ru ON ru.id = f.run_id
		WHERE ru.started_at >= $1 AND ru.started_at <= $2
		GROUP BY f.lens, f.severity
		ORDER BY f.lens ASC, f.severity ASC
	`, from.UTC().Format(time.RFC3339Nano), to.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, fmt.Errorf("store: reaction rollup: %w", err)
	}
	defer rows.Close()
	var out []ReactionRollup
	for rows.Next() {
		var r ReactionRollup
		if err := rows.Scan(&r.Lens, &r.Severity, &r.Reactions, &r.Positive, &r.Negative); err != nil {
			return nil, fmt.Errorf("store: scan reaction rollup: %w", err)
		}
		total := r.Positive + r.Negative
		if total > 0 {
			r.Precision = float64(r.Positive) / float64(total)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: reaction rollup rows: %w", err)
	}
	return out, nil
}
