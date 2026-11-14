package store

// #1006: attempt lineage, attempt-findings snapshots, and live A/B reports.
//
// The findings table is per run, and each execution replaces it. A
// comparison needs the source attempt's findings after the target attempt
// has already posted its own, so an attempt-findings snapshot is taken
// when an attempt finishes (and again when the next attempt starts, so a
// status write that never arrives does not lose the source half).
//
// The comparison report itself is the runner's output: it carries both
// attempts' digests and provider/model values plus the per-finding
// differences. The receiver stores it as JSONB and exposes it with the
// run diagnostics; it does not re-derive finding identity in SQL.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// ErrUnknownAttemptComparison means no comparison row matches the target
// attempt.
var ErrUnknownAttemptComparison = errors.New("store: unknown attempt comparison")

// AttemptComparison is one row in run_attempt_comparisons. Report is the
// runner's canonical JSON.
type AttemptComparison struct {
	RunID         string          `json:"run_id"`
	TargetAttempt int             `json:"target_attempt"`
	SourceRunID   string          `json:"source_run_id"`
	SourceAttempt int             `json:"source_attempt"`
	Report        json.RawMessage `json:"report"`
	CreatedAt     time.Time       `json:"created_at"`
}

// snapshotAttemptFindingsTx copies the run's current findings into the
// immutable per-attempt snapshot. ON CONFLICT keeps the first snapshot, so
// calling it at finish and again when the next attempt starts is
// idempotent.
func snapshotAttemptFindingsTx(ctx context.Context, tx *sql.Tx, runID string, attempt int) (int64, error) {
	result, err := tx.ExecContext(ctx, `
		INSERT INTO run_attempt_findings (
			run_id, attempt, id, lens, severity, kind, path, line,
			headline, rationale, posted, posted_comment_id, rejected_reason,
			reject_stage, validator_reason, validator_verdict,
			adversary_verdict, adversary_reason, recorded_at
		)
		SELECT run_id, $2, id, lens, severity, COALESCE(kind, ''), path, line,
			headline, rationale, (posted <> 0), posted_comment_id, rejected_reason,
			reject_stage, validator_reason, validator_verdict,
			adversary_verdict, adversary_reason, recorded_at
		FROM findings WHERE run_id = $1
		ON CONFLICT (run_id, attempt, id) DO NOTHING
	`, runID, attempt)
	if err != nil {
		return 0, fmt.Errorf("store: snapshot attempt findings: %w", err)
	}
	count, err := result.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: count attempt findings: %w", err)
	}
	return count, nil
}

// ListAttemptFindings returns the snapshot for one attempt, in finding-id
// order. A missing snapshot is an empty list, not an error: an attempt
// that predates the snapshot table still has live rows in findings.
func (s *Store) ListAttemptFindings(ctx context.Context, runID string, attempt int) ([]Finding, error) {
	if runID == "" || attempt < 1 {
		return nil, ErrUnknownRunAttempt
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, run_id, lens, severity, kind, path, line, headline,
			rationale, posted, posted_comment_id, rejected_reason, reject_stage,
			validator_reason, validator_verdict, adversary_verdict,
			adversary_reason, recorded_at
		FROM run_attempt_findings
		WHERE run_id = $1 AND attempt = $2
		ORDER BY id ASC
	`, runID, attempt)
	if err != nil {
		return nil, fmt.Errorf("store: list attempt findings: %w", err)
	}
	defer rows.Close()
	out := make([]Finding, 0)
	for rows.Next() {
		var (
			f                Finding
			kind             string
			posted           bool
			recordedAt       string
			validatorReason  sql.NullString
			validatorVerdict sql.NullString
			adversaryVerdict sql.NullString
			adversaryReason  sql.NullString
		)
		if err := rows.Scan(
			&f.ID, &f.RunID, &f.Lens, &f.Severity, &kind, &f.Path, &f.Line,
			&f.Headline, &f.Rationale, &posted, &f.PostedCommentID,
			&f.RejectedReason, &f.RejectStage, &validatorReason,
			&validatorVerdict, &adversaryVerdict, &adversaryReason,
			&recordedAt,
		); err != nil {
			return nil, fmt.Errorf("store: scan attempt finding: %w", err)
		}
		f.Kind = kind
		f.Posted = posted
		if validatorReason.Valid {
			f.ValidatorReason = &validatorReason.String
		}
		f.ValidatorVerdict = validatorVerdict.String
		f.AdversaryVerdict = adversaryVerdict.String
		f.AdversaryReason = adversaryReason.String
		if t, err := time.Parse(time.RFC3339Nano, recordedAt); err == nil {
			f.RecordedAt = t
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: attempt finding rows: %w", err)
	}
	return out, nil
}

// RecordAttemptComparison upserts the runner's report for a target
// attempt. A repeated delivery from the runner overwrites the same row
// instead of duplicating it.
func (s *Store) RecordAttemptComparison(ctx context.Context, c AttemptComparison) error {
	if c.RunID == "" || c.TargetAttempt < 1 {
		return errors.New("store: RecordAttemptComparison: invalid target")
	}
	if len(c.Report) == 0 || !json.Valid(c.Report) {
		return errors.New("store: RecordAttemptComparison: report must be valid JSON")
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO run_attempt_comparisons (
			run_id, target_attempt, source_run_id, source_attempt, report
		) VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (run_id, target_attempt) DO UPDATE SET
			source_run_id = excluded.source_run_id,
			source_attempt = excluded.source_attempt,
			report = excluded.report,
			created_at = clock_timestamp()
	`, c.RunID, c.TargetAttempt, c.SourceRunID, c.SourceAttempt, []byte(c.Report))
	if err != nil {
		return fmt.Errorf("store: record attempt comparison: %w", err)
	}
	return nil
}

// GetAttemptComparison returns the report for one target attempt.
func (s *Store) GetAttemptComparison(ctx context.Context, runID string, attempt int) (AttemptComparison, error) {
	var c AttemptComparison
	var report []byte
	err := s.db.QueryRowContext(ctx, `
		SELECT run_id, target_attempt, source_run_id, source_attempt, report, created_at
		FROM run_attempt_comparisons WHERE run_id = $1 AND target_attempt = $2
	`, runID, attempt).Scan(&c.RunID, &c.TargetAttempt, &c.SourceRunID, &c.SourceAttempt, &report, &c.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return AttemptComparison{}, ErrUnknownAttemptComparison
	}
	if err != nil {
		return AttemptComparison{}, fmt.Errorf("store: get attempt comparison: %w", err)
	}
	c.Report = json.RawMessage(report)
	return c, nil
}

// ListAttemptComparisons returns every comparison for a run, oldest target
// first.
func (s *Store) ListAttemptComparisons(ctx context.Context, runID string) ([]AttemptComparison, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT run_id, target_attempt, source_run_id, source_attempt, report, created_at
		FROM run_attempt_comparisons WHERE run_id = $1 ORDER BY target_attempt ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list attempt comparisons: %w", err)
	}
	defer rows.Close()
	var out []AttemptComparison
	for rows.Next() {
		var (
			c      AttemptComparison
			report []byte
		)
		if err := rows.Scan(&c.RunID, &c.TargetAttempt, &c.SourceRunID, &c.SourceAttempt, &report, &c.CreatedAt); err != nil {
			return nil, fmt.Errorf("store: scan attempt comparison: %w", err)
		}
		c.Report = json.RawMessage(report)
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: attempt comparison rows: %w", err)
	}
	return out, nil
}
