package store

// BOOP-534 (#1044): two-dimension PR review verdicts keyed by (run_id, attempt).
//
// Every PR review is judged on two explicit dimensions:
//   - ticket-completion: whether the change delivers what the linked ticket asked for;
//   - code-correctness: whether the change is correct and safe to merge.
//
// Rows are keyed by (run_id, attempt) so a rerun appends a fresh attempt's
// verdict without overwriting the prior attempt's record, while at-least-once
// runner retries for the same attempt remain idempotent via UPSERT.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"
)

// Closed verdict outcome vocabulary.
const (
	VerdictOutcomeMet    = "met"
	VerdictOutcomeNotMet = "not_met"
)

// Closed verdict evaluation source vocabulary.
const (
	VerdictSourceDeterministic = "deterministic"
	VerdictSourceJev           = "jev"
)

// ErrUnknownRunVerdict is returned when no verdict row matches the query.
var ErrUnknownRunVerdict = errors.New("store: unknown run verdict")

// DimensionVerdict is one component of a two-dimension PR review verdict.
type DimensionVerdict struct {
	Met       bool    `json:"met"`
	Score     float64 `json:"score"`
	Threshold float64 `json:"threshold"`
	Source    string  `json:"source"`
	Reason    string  `json:"reason"`
}

// RunVerdict is one row in run_verdicts.
type RunVerdict struct {
	RunID             string           `json:"run_id"`
	Attempt           int              `json:"attempt"`
	Outcome           string           `json:"outcome"`
	TicketCompletion  DimensionVerdict `json:"ticket_completion"`
	CodeCorrectness   DimensionVerdict `json:"code_correctness"`
	Missing           []string         `json:"missing"`
	LinkedIssueRef    string           `json:"linked_issue_ref,omitempty"`
	LinkedIssueDigest string           `json:"linked_issue_digest,omitempty"`
	RecordedAt        time.Time        `json:"recorded_at"`
}

func validateVerdictSource(src string) error {
	if src != VerdictSourceDeterministic && src != VerdictSourceJev {
		return fmt.Errorf("store: invalid verdict source %q", src)
	}
	return nil
}

func validateDimensionVerdict(name string, d DimensionVerdict) error {
	if math.IsNaN(d.Score) || math.IsInf(d.Score, 0) || d.Score < 0 || d.Score > 1 {
		return fmt.Errorf("store: %s score must be in [0, 1]", name)
	}
	if math.IsNaN(d.Threshold) || math.IsInf(d.Threshold, 0) || d.Threshold < 0.5 || d.Threshold > 0.95 {
		return fmt.Errorf("store: %s threshold must be in [0.5, 0.95]", name)
	}
	if err := validateVerdictSource(d.Source); err != nil {
		return fmt.Errorf("store: %s: %w", name, err)
	}
	return nil
}

func validateRunVerdict(v RunVerdict) error {
	if v.RunID == "" {
		return errors.New("store: UpsertRunVerdict: empty run_id")
	}
	if v.Attempt < 1 {
		return errors.New("store: UpsertRunVerdict: attempt must be positive")
	}
	if v.Outcome != VerdictOutcomeMet && v.Outcome != VerdictOutcomeNotMet {
		return fmt.Errorf("store: UpsertRunVerdict: invalid outcome %q", v.Outcome)
	}
	if err := validateDimensionVerdict("ticket_completion", v.TicketCompletion); err != nil {
		return err
	}
	if err := validateDimensionVerdict("code_correctness", v.CodeCorrectness); err != nil {
		return err
	}
	if v.LinkedIssueDigest != "" && !isSHA256Hex(v.LinkedIssueDigest) {
		return errors.New("store: UpsertRunVerdict: linked_issue_digest must be 64 lowercase hex characters")
	}
	return nil
}

// UpsertRunVerdict persists or updates the verdict for (run_id, attempt).
// Returns ErrUnknownRun when the referenced run does not exist yet.
func (s *Store) UpsertRunVerdict(ctx context.Context, v RunVerdict) error {
	if v.TicketCompletion.Source == "" {
		v.TicketCompletion.Source = VerdictSourceDeterministic
	}
	if v.CodeCorrectness.Source == "" {
		v.CodeCorrectness.Source = VerdictSourceDeterministic
	}
	if v.TicketCompletion.Threshold == 0 {
		v.TicketCompletion.Threshold = 0.8
	}
	if v.CodeCorrectness.Threshold == 0 {
		v.CodeCorrectness.Threshold = 0.8
	}
	if err := validateRunVerdict(v); err != nil {
		return err
	}
	missing := v.Missing
	if missing == nil {
		missing = []string{}
	}
	missingBytes, err := json.Marshal(missing)
	if err != nil {
		return fmt.Errorf("store: marshal verdict missing reasons: %w", err)
	}

	var exists string
	if err := s.db.QueryRowContext(ctx, `SELECT id FROM runs WHERE id = $1`, v.RunID).Scan(&exists); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrUnknownRun
		}
		return fmt.Errorf("store: check run for verdict: %w", err)
	}

	_, err = s.db.ExecContext(ctx, `
		INSERT INTO run_verdicts (
			run_id, attempt, outcome,
			ticket_completion_met, ticket_completion_score, ticket_completion_threshold,
			ticket_completion_source, ticket_completion_reason,
			code_correctness_met, code_correctness_score, code_correctness_threshold,
			code_correctness_source, code_correctness_reason,
			missing_json, linked_issue_ref, linked_issue_digest
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
		ON CONFLICT (run_id, attempt) DO UPDATE SET
			outcome                     = excluded.outcome,
			ticket_completion_met       = excluded.ticket_completion_met,
			ticket_completion_score     = excluded.ticket_completion_score,
			ticket_completion_threshold = excluded.ticket_completion_threshold,
			ticket_completion_source    = excluded.ticket_completion_source,
			ticket_completion_reason    = excluded.ticket_completion_reason,
			code_correctness_met        = excluded.code_correctness_met,
			code_correctness_score      = excluded.code_correctness_score,
			code_correctness_threshold  = excluded.code_correctness_threshold,
			code_correctness_source     = excluded.code_correctness_source,
			code_correctness_reason     = excluded.code_correctness_reason,
			missing_json                = excluded.missing_json,
			linked_issue_ref            = excluded.linked_issue_ref,
			linked_issue_digest         = excluded.linked_issue_digest,
			recorded_at                 = now()
	`,
		v.RunID, v.Attempt, v.Outcome,
		v.TicketCompletion.Met, v.TicketCompletion.Score, v.TicketCompletion.Threshold,
		v.TicketCompletion.Source, v.TicketCompletion.Reason,
		v.CodeCorrectness.Met, v.CodeCorrectness.Score, v.CodeCorrectness.Threshold,
		v.CodeCorrectness.Source, v.CodeCorrectness.Reason,
		string(missingBytes), v.LinkedIssueRef, v.LinkedIssueDigest,
	)
	if err != nil {
		return fmt.Errorf("store: upsert run verdict: %w", err)
	}
	return nil
}

// GetRunVerdict returns the verdict for one (run_id, attempt), or ErrUnknownRunVerdict.
func (s *Store) GetRunVerdict(ctx context.Context, runID string, attempt int) (RunVerdict, error) {
	if runID == "" || attempt < 1 {
		return RunVerdict{}, ErrUnknownRunVerdict
	}
	row, err := scanRunVerdict(s.db.QueryRowContext(ctx, `
		SELECT run_id, attempt, outcome,
			ticket_completion_met, ticket_completion_score, ticket_completion_threshold,
			ticket_completion_source, ticket_completion_reason,
			code_correctness_met, code_correctness_score, code_correctness_threshold,
			code_correctness_source, code_correctness_reason,
			missing_json, linked_issue_ref, linked_issue_digest, recorded_at
		FROM run_verdicts
		WHERE run_id = $1 AND attempt = $2
	`, runID, attempt))
	if errors.Is(err, sql.ErrNoRows) {
		return RunVerdict{}, ErrUnknownRunVerdict
	}
	if err != nil {
		return RunVerdict{}, fmt.Errorf("store: get run verdict: %w", err)
	}
	return row, nil
}

// GetLatestRunVerdict returns the verdict for the highest attempt of runID,
// or ErrUnknownRunVerdict when the run has no recorded verdict.
func (s *Store) GetLatestRunVerdict(ctx context.Context, runID string) (RunVerdict, error) {
	if runID == "" {
		return RunVerdict{}, ErrUnknownRunVerdict
	}
	row, err := scanRunVerdict(s.db.QueryRowContext(ctx, `
		SELECT run_id, attempt, outcome,
			ticket_completion_met, ticket_completion_score, ticket_completion_threshold,
			ticket_completion_source, ticket_completion_reason,
			code_correctness_met, code_correctness_score, code_correctness_threshold,
			code_correctness_source, code_correctness_reason,
			missing_json, linked_issue_ref, linked_issue_digest, recorded_at
		FROM run_verdicts
		WHERE run_id = $1
		ORDER BY attempt DESC
		LIMIT 1
	`, runID))
	if errors.Is(err, sql.ErrNoRows) {
		return RunVerdict{}, ErrUnknownRunVerdict
	}
	if err != nil {
		return RunVerdict{}, fmt.Errorf("store: get latest run verdict: %w", err)
	}
	return row, nil
}

// ListRunVerdicts returns every recorded verdict for a run, oldest attempt first.
func (s *Store) ListRunVerdicts(ctx context.Context, runID string) ([]RunVerdict, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT run_id, attempt, outcome,
			ticket_completion_met, ticket_completion_score, ticket_completion_threshold,
			ticket_completion_source, ticket_completion_reason,
			code_correctness_met, code_correctness_score, code_correctness_threshold,
			code_correctness_source, code_correctness_reason,
			missing_json, linked_issue_ref, linked_issue_digest, recorded_at
		FROM run_verdicts
		WHERE run_id = $1
		ORDER BY attempt ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list run verdicts: %w", err)
	}
	defer rows.Close()
	var out []RunVerdict
	for rows.Next() {
		v, err := scanRunVerdict(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan run verdict: %w", err)
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list run verdicts rows: %w", err)
	}
	return out, nil
}

func scanRunVerdict(r rowScanner) (RunVerdict, error) {
	var (
		v           RunVerdict
		missingJSON string
		recordedAt  string
	)
	if err := r.Scan(
		&v.RunID, &v.Attempt, &v.Outcome,
		&v.TicketCompletion.Met, &v.TicketCompletion.Score, &v.TicketCompletion.Threshold,
		&v.TicketCompletion.Source, &v.TicketCompletion.Reason,
		&v.CodeCorrectness.Met, &v.CodeCorrectness.Score, &v.CodeCorrectness.Threshold,
		&v.CodeCorrectness.Source, &v.CodeCorrectness.Reason,
		&missingJSON, &v.LinkedIssueRef, &v.LinkedIssueDigest, &recordedAt,
	); err != nil {
		return RunVerdict{}, err
	}
	if missingJSON != "" {
		if err := json.Unmarshal([]byte(missingJSON), &v.Missing); err != nil {
			return RunVerdict{}, fmt.Errorf("parse missing_json: %w", err)
		}
	}
	if v.Missing == nil {
		v.Missing = []string{}
	}
	if t, err := time.Parse(time.RFC3339Nano, recordedAt); err == nil {
		v.RecordedAt = t
	}
	return v, nil
}
