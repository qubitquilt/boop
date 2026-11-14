package store

// #1005: immutable review attempts.
//
// An attempt is one pipeline execution. It pins the input,
// configuration and code digests the execution is allowed to resume.
// Rows are append-only: an attempt is never re-bound to different
// digests, and a later execution appends the next attempt instead of
// editing the previous one.
//
// AcquireRunAttempt is the whole resume decision in one transaction:
//
//   - no attempt yet -> create attempt 1;
//   - the newest attempt is running and its digests match -> resume it,
//     filling an unbound input digest on the way;
//   - the newest attempt is running and a digest differs -> mark it
//     digest_mismatch and return ErrAttemptDigestMismatch, so the caller
//     executes no further stage;
//   - the newest attempt is terminal -> append the next attempt.
//
// The status vocabulary is closed and its transitions are explicit.
// running may become any terminal status; a terminal status never
// moves again. The receiver's terminal run-status write finishes the
// running attempt, and a digest mismatch finishes it directly.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// Review attempt statuses. The vocabulary is closed: an attempt is
// running, it finished, or it was refused because a digest changed.
const (
	RunAttemptRunning        = "running"
	RunAttemptPassed         = "passed"
	RunAttemptFailed         = "failed"
	RunAttemptDigestMismatch = "digest_mismatch"
)

// ErrAttemptDigestMismatch means the newest running attempt is bound to
// different digests than the executing pod supplied. The attempt has
// already been marked terminal when this is returned.
var ErrAttemptDigestMismatch = errors.New("store: review attempt digest mismatch")

// ErrAttemptTransition means a status transition is not allowed by the
// attempt state machine.
var ErrAttemptTransition = errors.New("store: review attempt transition not allowed")

// ErrUnknownRunAttempt means no attempt row matches the run and number.
var ErrUnknownRunAttempt = errors.New("store: unknown run attempt")

// RunAttempt is one row in run_attempts.
type RunAttempt struct {
	RunID               string `json:"run_id"`
	Attempt             int    `json:"attempt"`
	InputDigest         string `json:"input_digest"`
	ConfigurationDigest string `json:"configuration_digest"`
	CodeDigest          string `json:"code_digest"`
	Status              string `json:"status"`
	// #1006: the attempt whose frozen inputs this execution reused. Empty
	// on a run's first attempt or when the previous attempt's inputs were
	// not comparable.
	SourceRunID   string     `json:"source_run_id,omitempty"`
	SourceAttempt int        `json:"source_attempt,omitempty"`
	Model         string     `json:"model,omitempty"`
	Provider      string     `json:"provider,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
	FinishedAt    *time.Time `json:"finished_at,omitempty"`
}

// AttemptDigests is what a pod presents when it acquires an attempt.
// InputDigest is empty until the freeze boundary has resolved the
// inputs; the acquisition that carries it binds or verifies it.
type AttemptDigests struct {
	InputDigest         string
	ConfigurationDigest string
	CodeDigest          string
	// #1006: the live provider/model that executed this attempt. They are
	// recorded on the row so a comparison reports provider/model
	// variation without re-reading the call ledger.
	Model    string
	Provider string
}

func validAttemptStatus(status string) bool {
	switch status {
	case RunAttemptRunning, RunAttemptPassed, RunAttemptFailed, RunAttemptDigestMismatch:
		return true
	}
	return false
}

func terminalAttemptStatus(status string) bool {
	return status == RunAttemptPassed || status == RunAttemptFailed || status == RunAttemptDigestMismatch
}

// attemptTransitionAllowed reports whether from may become to.
// Repeating the same status is idempotent, not a transition.
func attemptTransitionAllowed(from, to string) bool {
	if from == to {
		return true
	}
	return from == RunAttemptRunning && terminalAttemptStatus(to)
}

func validateAttemptDigests(d AttemptDigests) error {
	if d.InputDigest != "" && !isSHA256Hex(d.InputDigest) {
		return errors.New("store: attempt input digest must be 64 lowercase hex characters")
	}
	if !isSHA256Hex(d.ConfigurationDigest) {
		return errors.New("store: attempt configuration digest must be 64 lowercase hex characters")
	}
	if d.CodeDigest == "" || len(d.CodeDigest) > 128 {
		return errors.New("store: attempt code digest must be a non-empty identifier")
	}
	if len(d.Model) > 256 || len(d.Provider) > 128 {
		return errors.New("store: attempt model/provider too long")
	}
	return nil
}

// attemptCanBeComparisonSource reports whether a terminal attempt actually
// executed. A digest_mismatch is terminal but never ran, so it is not a
// baseline for a comparison.
func attemptCanBeComparisonSource(status string) bool {
	return status == RunAttemptPassed || status == RunAttemptFailed
}

// AcquireRunAttempt creates, resumes, or refuses the newest attempt for
// a run. The bool reports whether the returned attempt was resumed;
// ErrAttemptDigestMismatch carries the row that was refused.
func (s *Store) AcquireRunAttempt(ctx context.Context, runID string, d AttemptDigests) (RunAttempt, bool, error) {
	if runID == "" {
		return RunAttempt{}, false, errors.New("store: AcquireRunAttempt: empty run_id")
	}
	if err := validateAttemptDigests(d); err != nil {
		return RunAttempt{}, false, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return RunAttempt{}, false, fmt.Errorf("store: begin attempt acquisition: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful commit

	// One row per run serializes two pods racing to acquire the same
	// attempt, including the no-attempt-yet case.
	var locked string
	if err := tx.QueryRowContext(ctx, `SELECT id FROM runs WHERE id = $1 FOR UPDATE`, runID).Scan(&locked); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return RunAttempt{}, false, ErrUnknownRun
		}
		return RunAttempt{}, false, fmt.Errorf("store: lock run for attempt: %w", err)
	}

	latest, found, err := latestAttemptTx(ctx, tx, runID)
	if err != nil {
		return RunAttempt{}, false, err
	}
	if !found {
		row, err := insertAttemptTx(ctx, tx, runID, 1, d, RunAttemptRunning, "", 0)
		if err != nil {
			return RunAttempt{}, false, err
		}
		if err := tx.Commit(); err != nil {
			return RunAttempt{}, false, fmt.Errorf("store: commit attempt acquisition: %w", err)
		}
		return row, false, nil
	}

	if latest.Status == RunAttemptRunning {
		mismatch := latest.CodeDigest != d.CodeDigest ||
			latest.ConfigurationDigest != d.ConfigurationDigest ||
			(d.InputDigest != "" && latest.InputDigest != "" && latest.InputDigest != d.InputDigest)
		if mismatch {
			row, err := updateAttemptStatusTx(ctx, tx, runID, latest.Attempt, RunAttemptDigestMismatch)
			if err != nil {
				return RunAttempt{}, false, err
			}
			if err := tx.Commit(); err != nil {
				return RunAttempt{}, false, fmt.Errorf("store: commit attempt mismatch: %w", err)
			}
			return row, false, ErrAttemptDigestMismatch
		}
		// The input digest is bound at the freeze boundary. Binding it
		// is the only write a running attempt accepts after creation;
		// an already-bound digest that matches is idempotent.
		if d.InputDigest != "" && latest.InputDigest == "" {
			if _, err := markAttemptStageEvents(ctx, tx, runID, latest.Attempt); err != nil {
				return RunAttempt{}, false, err
			}
			row, err := setAttemptInputDigestTx(ctx, tx, runID, latest.Attempt, d.InputDigest)
			if err != nil {
				return RunAttempt{}, false, err
			}
			if err := tx.Commit(); err != nil {
				return RunAttempt{}, false, fmt.Errorf("store: commit attempt input binding: %w", err)
			}
			return row, true, nil
		}
		if _, err := markAttemptStageEvents(ctx, tx, runID, latest.Attempt); err != nil {
			return RunAttempt{}, false, err
		}
		if err := tx.Commit(); err != nil {
			return RunAttempt{}, false, fmt.Errorf("store: commit attempt resume: %w", err)
		}
		return latest, true, nil
	}

	// #1006: preserve the finished attempt's findings before the next
	// execution replaces the per-run findings table. The snapshot is the
	// source half of the comparison; the previous attempt is the lineage
	// the new row names. Only an attempt that actually executed is a
	// baseline: a digest_mismatch never ran, so snapshoting it would copy
	// the prior attempt's live findings under the wrong attempt number.
	sourceRunID := ""
	sourceAttempt := 0
	if attemptCanBeComparisonSource(latest.Status) {
		if _, err := snapshotAttemptFindingsTx(ctx, tx, runID, latest.Attempt); err != nil {
			return RunAttempt{}, false, err
		}
		sourceRunID = runID
		sourceAttempt = latest.Attempt
	}
	// A fresh execution gets a fresh stage projection, but the prior
	// attempt's events remain immutable and retain their original attempt
	// id. Reset only the projection; the next stage-state write appends the
	// first events for this new attempt.
	if _, err := tx.ExecContext(ctx, `DELETE FROM run_stage_state WHERE run_id = $1`, runID); err != nil {
		return RunAttempt{}, false, fmt.Errorf("store: reset stage projection for new attempt: %w", err)
	}
	row, err := insertAttemptTx(ctx, tx, runID, latest.Attempt+1, d, RunAttemptRunning, sourceRunID, sourceAttempt)
	if err != nil {
		return RunAttempt{}, false, err
	}
	if err := tx.Commit(); err != nil {
		return RunAttempt{}, false, fmt.Errorf("store: commit next attempt: %w", err)
	}
	return row, false, nil
}

// markAttemptStageEvents associates legacy unbound stage events for a run
// with the attempt that first successfully bound its input digest. Once an
// event carries a positive attempt number, it is never re-written.
func markAttemptStageEvents(ctx context.Context, tx *sql.Tx, runID string, attempt int) (int64, error) {
	result, err := tx.ExecContext(ctx, `
		UPDATE run_stage_events SET attempt = $2
		WHERE run_id = $1 AND attempt = 0 AND id > COALESCE((
			SELECT MAX(id) FROM run_stage_events WHERE run_id = $1 AND attempt > 0
		), 0)
	`, runID, attempt)
	if err != nil {
		return 0, fmt.Errorf("store: bind legacy stage events: %w", err)
	}
	count, err := result.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("store: count bound stage events: %w", err)
	}
	return count, nil
}

// TransitionRunAttempt applies one explicit status transition.
func (s *Store) TransitionRunAttempt(ctx context.Context, runID string, attempt int, status string) (RunAttempt, error) {
	if runID == "" {
		return RunAttempt{}, errors.New("store: TransitionRunAttempt: empty run_id")
	}
	if attempt < 1 {
		return RunAttempt{}, errors.New("store: TransitionRunAttempt: attempt must be positive")
	}
	if !validAttemptStatus(status) {
		return RunAttempt{}, fmt.Errorf("store: TransitionRunAttempt: unknown status %q", status)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return RunAttempt{}, fmt.Errorf("store: begin attempt transition: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful commit
	row, err := getAttemptTx(ctx, tx, runID, attempt, true)
	if err != nil {
		return RunAttempt{}, err
	}
	if !attemptTransitionAllowed(row.Status, status) {
		return RunAttempt{}, fmt.Errorf("%w: %s -> %s", ErrAttemptTransition, row.Status, status)
	}
	if row.Status != status {
		row, err = updateAttemptStatusTx(ctx, tx, runID, attempt, status)
		if err != nil {
			return RunAttempt{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return RunAttempt{}, fmt.Errorf("store: commit attempt transition: %w", err)
	}
	return row, nil
}

// FinishLatestRunAttempt finishes the newest running attempt when the
// runner reports a terminal run status. It is a no-op when the run has
// no running attempt, so a digest-mismatch attempt stays digest_mismatch
// and a terminal attempt is never reopened.
func (s *Store) FinishLatestRunAttempt(ctx context.Context, runID, status string) error {
	if runID == "" {
		return errors.New("store: FinishLatestRunAttempt: empty run_id")
	}
	if !terminalAttemptStatus(status) {
		return fmt.Errorf("store: FinishLatestRunAttempt: %q is not terminal", status)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin attempt finish: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful commit
	var attempt int
	err = tx.QueryRowContext(ctx, `
		SELECT attempt FROM run_attempts
		WHERE run_id = $1 AND status = $2
		ORDER BY attempt DESC LIMIT 1
		FOR UPDATE
	`, runID, RunAttemptRunning).Scan(&attempt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("store: select running attempt: %w", err)
	}
	if _, err := updateAttemptStatusTx(ctx, tx, runID, attempt, status); err != nil {
		return err
	}
	// #1006: the finished attempt's findings become the snapshot a later
	// comparison reads. The runner posts findings before its terminal
	// status, so this is the complete batch. ON CONFLICT keeps an earlier
	// snapshot (taken when the next attempt was created) intact.
	if _, err := snapshotAttemptFindingsTx(ctx, tx, runID, attempt); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit attempt finish: %w", err)
	}
	return nil
}

// GetRunAttempt returns one attempt, or ErrUnknownRunAttempt.
func (s *Store) GetRunAttempt(ctx context.Context, runID string, attempt int) (RunAttempt, error) {
	if runID == "" || attempt < 1 {
		return RunAttempt{}, ErrUnknownRunAttempt
	}
	return scanRunAttempt(s.db.QueryRowContext(ctx, `
		SELECT run_id, attempt, input_digest, configuration_digest, code_digest,
			status, source_run_id, source_attempt, model, provider, created_at, finished_at
		FROM run_attempts WHERE run_id = $1 AND attempt = $2
	`, runID, attempt))
}

// ListRunAttempts returns every attempt for a run, oldest first.
func (s *Store) ListRunAttempts(ctx context.Context, runID string) ([]RunAttempt, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT run_id, attempt, input_digest, configuration_digest, code_digest,
			status, source_run_id, source_attempt, model, provider, created_at, finished_at
		FROM run_attempts WHERE run_id = $1 ORDER BY attempt ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list run attempts: %w", err)
	}
	defer rows.Close()
	var out []RunAttempt
	for rows.Next() {
		row, err := scanRunAttempt(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan run attempt: %w", err)
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: run attempt rows: %w", err)
	}
	return out, nil
}

func latestAttemptTx(ctx context.Context, tx *sql.Tx, runID string) (RunAttempt, bool, error) {
	row, err := scanRunAttempt(tx.QueryRowContext(ctx, `
		SELECT run_id, attempt, input_digest, configuration_digest, code_digest,
			status, source_run_id, source_attempt, model, provider, created_at, finished_at
		FROM run_attempts WHERE run_id = $1
		ORDER BY attempt DESC LIMIT 1
		FOR UPDATE
	`, runID))
	if errors.Is(err, sql.ErrNoRows) {
		return RunAttempt{}, false, nil
	}
	if err != nil {
		return RunAttempt{}, false, fmt.Errorf("store: latest run attempt: %w", err)
	}
	return row, true, nil
}

func getAttemptTx(ctx context.Context, tx *sql.Tx, runID string, attempt int, lock bool) (RunAttempt, error) {
	query := `
		SELECT run_id, attempt, input_digest, configuration_digest, code_digest,
			status, source_run_id, source_attempt, model, provider, created_at, finished_at
		FROM run_attempts WHERE run_id = $1 AND attempt = $2`
	if lock {
		query += ` FOR UPDATE`
	}
	row, err := scanRunAttempt(tx.QueryRowContext(ctx, query, runID, attempt))
	if errors.Is(err, sql.ErrNoRows) {
		return RunAttempt{}, ErrUnknownRunAttempt
	}
	if err != nil {
		return RunAttempt{}, fmt.Errorf("store: get run attempt: %w", err)
	}
	return row, nil
}

func insertAttemptTx(ctx context.Context, tx *sql.Tx, runID string, attempt int, d AttemptDigests, status, sourceRunID string, sourceAttempt int) (RunAttempt, error) {
	_, err := tx.ExecContext(ctx, `
		INSERT INTO run_attempts (
			run_id, attempt, input_digest, configuration_digest, code_digest, status,
			source_run_id, source_attempt, model, provider
		)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
	`, runID, attempt, d.InputDigest, d.ConfigurationDigest, d.CodeDigest, status,
		sourceRunID, sourceAttempt, d.Model, d.Provider)
	if err != nil {
		return RunAttempt{}, fmt.Errorf("store: insert run attempt: %w", err)
	}
	return getAttemptTx(ctx, tx, runID, attempt, false)
}

func updateAttemptStatusTx(ctx context.Context, tx *sql.Tx, runID string, attempt int, status string) (RunAttempt, error) {
	_, err := tx.ExecContext(ctx, `
		UPDATE run_attempts SET
			status = $3,
			finished_at = CASE WHEN $3 = 'running' THEN NULL ELSE clock_timestamp() END
		WHERE run_id = $1 AND attempt = $2
	`, runID, attempt, status)
	if err != nil {
		return RunAttempt{}, fmt.Errorf("store: update run attempt status: %w", err)
	}
	return getAttemptTx(ctx, tx, runID, attempt, false)
}

func setAttemptInputDigestTx(ctx context.Context, tx *sql.Tx, runID string, attempt int, digest string) (RunAttempt, error) {
	_, err := tx.ExecContext(ctx, `
		UPDATE run_attempts SET input_digest = $3
		WHERE run_id = $1 AND attempt = $2 AND input_digest = ''
	`, runID, attempt, digest)
	if err != nil {
		return RunAttempt{}, fmt.Errorf("store: bind run attempt input: %w", err)
	}
	return getAttemptTx(ctx, tx, runID, attempt, false)
}

func scanRunAttempt(r rowScanner) (RunAttempt, error) {
	var (
		a          RunAttempt
		createdAt  string
		finishedAt sql.NullString
	)
	if err := r.Scan(&a.RunID, &a.Attempt, &a.InputDigest, &a.ConfigurationDigest,
		&a.CodeDigest, &a.Status, &a.SourceRunID, &a.SourceAttempt,
		&a.Model, &a.Provider, &createdAt, &finishedAt); err != nil {
		return RunAttempt{}, err
	}
	if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		a.CreatedAt = t
	}
	if finishedAt.Valid {
		if t, err := time.Parse(time.RFC3339Nano, finishedAt.String); err == nil {
			a.FinishedAt = &t
		}
	}
	return a, nil
}
