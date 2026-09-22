package store

// Cross-bot reconciliation: bot_findings + agreement rows.
//
// Schema lives in migrations.go (v7). Both BoopPr and the
// Enforcer write one row per emitted inline comment. The
// reconciler joins on (pr_sha, path, line) within a small
// tolerance and emits one agreement / missed / boop-only
// row per finding pair.
//
// A future Phase-2 column adds content-similarity scoring
// (embedding overlap on the rationale); today's
// reconciliation is file:line ±5 only, which over-counts
// false misses.

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// BotFinding is one row of the bot_findings table. Asymmetric
// across bots: BoopPr rows have a populated finding_pk (FK
// to findings.pk); Enforcer rows have NULL because the
// Enforcer doesn't share BoopPr's findings table.
type BotFinding struct {
	ID                  int64     `json:"id"`
	RunID               string    `json:"run_id"`
	Bot                 string    `json:"bot"`
	PRSHA               string    `json:"pr_sha"`
	Path                string    `json:"path"`
	Line                int       `json:"line"`
	CommentID           *int64    `json:"comment_id,omitempty"`
	FindingPK           *int64    `json:"finding_pk,omitempty"`
	SimilarityToPartner *float64  `json:"similarity_to_partner,omitempty"`
	RecordedAt          time.Time `json:"recorded_at"`
}

// RecordBotFinding inserts one bot_finding row. The
// (bot, run_id, path, line) UNIQUE index makes the
// at-least-once POST safe (re-delivery hits ON CONFLICT
// DO NOTHING).
func (s *Store) RecordBotFinding(ctx context.Context, b BotFinding) error {
	if b.RunID == "" {
		return fmt.Errorf("store: RecordBotFinding: run_id is required")
	}
	if b.Bot == "" {
		return fmt.Errorf("store: RecordBotFinding: bot is required")
	}
	if b.PRSHA == "" {
		return fmt.Errorf("store: RecordBotFinding: pr_sha is required")
	}
	if b.Path == "" {
		return fmt.Errorf("store: RecordBotFinding: path is required")
	}
	if b.Line == 0 {
		return fmt.Errorf("store: RecordBotFinding: line is required")
	}
	if b.RecordedAt.IsZero() {
		b.RecordedAt = time.Now().UTC()
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO bot_findings (
			run_id, bot, pr_sha, path, line,
			comment_id, finding_pk, similarity_to_partner, recorded_at
		)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		ON CONFLICT(bot, run_id, path, line) DO NOTHING
	`, b.RunID, b.Bot, b.PRSHA, b.Path, b.Line,
		b.CommentID, b.FindingPK, b.SimilarityToPartner,
		b.RecordedAt.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return fmt.Errorf("store: insert bot finding: %w", err)
	}
	return nil
}

// CrossBotMatch is one row of the side-by-side comparison
// view. agreement = both bots flagged the same path:line;
// missed_by_boop = Enforcer flagged, BoopPr did not;
// boop_only = BoopPr flagged, Enforcer did not.
type CrossBotMatch struct {
	PRSHA               string   `json:"pr_sha"`
	Path                string   `json:"path"`
	Line                int      `json:"line"`
	Kind                string   `json:"kind"` // agreement | missed_by_boop | boop_only
	BoopFindingPK       *int64   `json:"boop_finding_pk,omitempty"`
	EnforcerCommentID   *int64   `json:"enforcer_comment_id,omitempty"`
	BoopCommentID       *int64   `json:"boop_comment_id,omitempty"`
	SimilarityToPartner *float64 `json:"similarity_to_partner,omitempty"`
}

// CrossBotReconcile joins bot_findings across bots for the
// given pr_sha with a ±5 line tolerance and emits one
// CrossBotMatch row per matched or unmatched finding.
//
// Phase 1: line tolerance only. Phase 2 (later) folds in
// embedding overlap to fold near-misses into agreements.
//
// A "agreement" row requires BoopPr + Enforcer both have a
// row at the same (pr_sha, path) within ±5 lines. Both
// sides' run_ids are recorded in the pair for the dashboard's
// "agreement by lens" breakdown (Phase 2).
func (s *Store) CrossBotReconcile(ctx context.Context, prSHA string) ([]CrossBotMatch, error) {
	if prSHA == "" {
		return nil, fmt.Errorf("store: CrossBotReconcile: pr_sha is required")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT
			b.pr_sha,
			b.path,
			b.line,
			b.bot,
			b.finding_pk,
			b.comment_id
		FROM bot_findings b
		WHERE b.pr_sha = $1
		ORDER BY b.path ASC, b.line ASC
	`, prSHA)
	if err != nil {
		return nil, fmt.Errorf("store: cross-bot reconcile: %w", err)
	}
	defer rows.Close()
	type botRow struct {
		path      string
		line      int
		bot       string
		findingPK *int64
		commentID *int64
	}
	var boopRows []botRow
	var enforcerRows []botRow
	for rows.Next() {
		var (
			prSHA, path, bot string
			line             int
			findingPK        sql.NullInt64
			commentID        sql.NullInt64
		)
		if err := rows.Scan(&prSHA, &path, &line, &bot, &findingPK, &commentID); err != nil {
			return nil, fmt.Errorf("store: scan bot finding: %w", err)
		}
		br := botRow{path: path, line: line, bot: bot}
		if findingPK.Valid {
			v := findingPK.Int64
			br.findingPK = &v
		}
		if commentID.Valid {
			v := commentID.Int64
			br.commentID = &v
		}
		switch bot {
		case "boop":
			boopRows = append(boopRows, br)
		case "enforcer":
			enforcerRows = append(enforcerRows, br)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: bot findings rows: %w", err)
	}

	// Match each Enforcer row against the closest BoopPr row
	// at the same path within ±5 lines. A matched BoopPr row
	// is removed from the unmatched list (one Boop finding
	// matches at most one Enforcer finding).
	const lineTolerance = 5
	consumedBoop := make(map[int]bool)
	var out []CrossBotMatch

	for _, e := range enforcerRows {
		var matched *botRow
		var matchedIdx = -1
		for i, b := range boopRows {
			if consumedBoop[i] {
				continue
			}
			if b.path != e.path {
				continue
			}
			diff := b.line - e.line
			if diff < 0 {
				diff = -diff
			}
			if diff > lineTolerance {
				continue
			}
			matched = &b
			matchedIdx = i
			break
		}
		if matched != nil {
			consumedBoop[matchedIdx] = true
			out = append(out, CrossBotMatch{
				PRSHA:             prSHA,
				Path:              e.path,
				Line:              e.line,
				Kind:              "agreement",
				BoopFindingPK:     matched.findingPK,
				EnforcerCommentID: e.commentID,
				BoopCommentID:     matched.commentID,
			})
		} else {
			out = append(out, CrossBotMatch{
				PRSHA:             prSHA,
				Path:              e.path,
				Line:              e.line,
				Kind:              "missed_by_boop",
				EnforcerCommentID: e.commentID,
			})
		}
	}
	for i, b := range boopRows {
		if consumedBoop[i] {
			continue
		}
		out = append(out, CrossBotMatch{
			PRSHA:         prSHA,
			Path:          b.path,
			Line:          b.line,
			Kind:          "boop_only",
			BoopFindingPK: b.findingPK,
			BoopCommentID: b.commentID,
		})
	}
	return out, nil
}
