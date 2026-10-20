package store

// Durable workflow stage state (BOOP-370).
//
// The runner's staged review walks an ordered list of stages. Which
// of them a run has already passed used to live only in the GitHub
// status comment, in a hidden `<!-- boop-state: ... -->` marker. That
// marker is best-effort: the runner swallows a failed PATCH, so a pod
// death between two PATCHes loses the state of the stages that
// already passed.
//
// This table is the durable copy. The runner writes a row after every
// stage passes and reads the rows back when it starts, so a pod death
// costs the run the stage that was in flight and nothing more.
//
// The status comment stays the user-visible mirror; the runner keeps
// writing the marker. The contract is in docs/workflow-contract.md
// (clause C4).

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// Stage state statuses. The vocabulary is closed: a stage passed, it
// failed, or it is still running. The absence of a row is a stage that
// has not been reported on at all.
const (
	// StageStatePassed means the stage completed and its gate
	// accepted the result.
	StageStatePassed = "passed"
	// StageStateFailed means the stage exhausted its retry budget
	// or its gate rejected the result.
	StageStateFailed = "failed"
	// StageStateRunning means the stage is in flight. It carries the
	// attempt count of a stage that has not passed yet, which is the
	// retry budget a pod death must not reset (BOOP-373).
	StageStateRunning = "running"
)

// validStageStatus reports whether a status is one of the three
// answers the vocabulary has: the stage passed, the stage failed, or
// the stage is still running.
func validStageStatus(status string) bool {
	return status == StageStatePassed || status == StageStateFailed || status == StageStateRunning
}

// RunStageState is one row in the run_stage_state table — the
// durable state of one stage of one run.
//
// Scope is empty for a macro stage and names the macro stage for a
// sub-stage, so a row maps one-to-one onto the status marker's
// {passed, sub} shape. The runner is the only writer; the receiver
// stamps updated_at with the server's clock.
type RunStageState struct {
	RunID     string    `json:"run_id"`
	Scope     string    `json:"scope"`
	Stage     string    `json:"stage"`
	Status    string    `json:"status"`
	Attempts  int       `json:"attempts"`
	UpdatedAt time.Time `json:"updated_at"`
}

// StageStateUpdate is what a caller writes. Attempts is a pointer so
// "the caller did not report an attempt count" is distinct from "the
// caller reported zero attempts": a write that leaves it nil keeps the
// stored count, which is what keeps a retry budget from being reset
// by a write that does not carry one.
type StageStateUpdate struct {
	Scope    string
	Stage    string
	Status   string
	Attempts *int
}

// UpsertRunStageState records the state of one stage of a run.
//
// runStageStateUpsert is the write both the single-row path and the
// batch path use, so the conflict rule lives in one place.
//
// The rule, in three parts: a terminal outcome always replaces the
// previous one, a terminal outcome is never erased by a later
// "running" (the stage failed, and the next attempt starting does not
// make that go away), and a non-terminal one ("running", "retrying")
// replaces a non-terminal one — so every value the vocabulary names
// can be stored.
//
// Re-deliveries are idempotent: the (run_id, scope, stage) primary
// key makes a second write for the same stage an update, not a
// duplicate row. The runner is at-least-once — a retried POST must
// not double-count — so the attempt count is only overwritten when
// the caller supplies one.
const runStageStateUpsert = `
	INSERT INTO run_stage_state (run_id, scope, stage, status, attempts, updated_at)
	VALUES ($1, $2, $3, $4, COALESCE($5, 0), $6)
	ON CONFLICT(run_id, scope, stage) DO UPDATE SET
		status     = CASE
			WHEN excluded.status IN ('passed', 'failed') THEN excluded.status
			WHEN run_stage_state.status IN ('passed', 'failed') THEN run_stage_state.status
			ELSE excluded.status
		END,
		attempts   = COALESCE($5, run_stage_state.attempts),
		updated_at = excluded.updated_at
`
func (s *Store) UpsertRunStageState(ctx context.Context, runID string, upd StageStateUpdate) (RunStageState, error) {
	if runID == "" {
		return RunStageState{}, fmt.Errorf("store: UpsertRunStageState: empty run_id")
	}
	if upd.Stage == "" {
		return RunStageState{}, fmt.Errorf("store: UpsertRunStageState: empty stage")
	}
	status := upd.Status
	if status == "" {
		status = StageStatePassed
	}
	if !validStageStatus(status) {
		return RunStageState{}, fmt.Errorf("store: UpsertRunStageState: unknown status %q", status)
	}
	now := time.Now().UTC()
	var attempts any
	if upd.Attempts != nil {
		attempts = *upd.Attempts
	}
	_, err := s.db.ExecContext(ctx, runStageStateUpsert,
		runID, upd.Scope, upd.Stage, status, attempts, now.Format(time.RFC3339Nano),
	)
	if err != nil {
		return RunStageState{}, fmt.Errorf("store: upsert run stage state: %w", err)
	}
	return s.GetRunStageState(ctx, runID, upd.Scope, upd.Stage)
}

// UpsertRunStageStates records the whole stage state of a run in one
// transaction.
//
// The runner writes the state after every stage passes, and each
// write carries every stage that has passed so far. One transaction
// for the batch means the state a reader sees is never half of one
// stage and half of another.
//
// The batch is an upsert, not a replace: a row the batch does not
// mention keeps its stored value. A stage that failed keeps its
// 'failed' row, and a stage the batch does not carry an attempt count
// for keeps its stored count.
func (s *Store) UpsertRunStageStates(ctx context.Context, runID string, upds []StageStateUpdate) error {
	if runID == "" {
		return fmt.Errorf("store: UpsertRunStageStates: empty run_id")
	}
	if len(upds) == 0 {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin stage state tx: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful commit
	now := time.Now().UTC().Format(time.RFC3339Nano)
	for _, upd := range upds {
		if upd.Stage == "" {
			return fmt.Errorf("store: UpsertRunStageStates: empty stage")
		}
		status := upd.Status
		if status == "" {
			status = StageStatePassed
		}
		if !validStageStatus(status) {
			return fmt.Errorf("store: UpsertRunStageStates: unknown status %q", status)
		}
		var attempts any
		if upd.Attempts != nil {
			attempts = *upd.Attempts
		}
		if _, err := tx.ExecContext(ctx, runStageStateUpsert,
			runID, upd.Scope, upd.Stage, status, attempts, now,
		); err != nil {
			return fmt.Errorf("store: upsert run stage state: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit stage state: %w", err)
	}
	return nil
}

// GetRunStageState returns the durable state of one stage, or
// sql.ErrNoRows when the stage has no row yet.
func (s *Store) GetRunStageState(ctx context.Context, runID, scope, stage string) (RunStageState, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT run_id, scope, stage, status, attempts, updated_at
		FROM run_stage_state
		WHERE run_id = $1 AND scope = $2 AND stage = $3
	`, runID, scope, stage)
	return scanRunStageState(row)
}

// ListRunStageState returns every stage-state row for a run, ordered
// by scope then stage. The runner reads this to rebuild the passed
// list on start; the admin console reads it to draw the stage list.
func (s *Store) ListRunStageState(ctx context.Context, runID string) ([]RunStageState, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT run_id, scope, stage, status, attempts, updated_at
		FROM run_stage_state
		WHERE run_id = $1
		ORDER BY scope ASC, stage ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list run stage state: %w", err)
	}
	defer rows.Close()
	var out []RunStageState
	for rows.Next() {
		st, err := scanRunStageState(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan run stage state: %w", err)
		}
		out = append(out, st)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: run stage state rows: %w", err)
	}
	return out, nil
}

// CopyRunStageState copies a run's stage state onto another run.
//
// A retrigger starts a new run — a new Job name, a new row — but it
// continues the same review: the stages the prior run passed are
// still passed, and the stages it never reached still have to run.
// Copying the state is what makes the new run a narrow re-run
// instead of a fresh review that repeats work the prior run already
// paid for.
//
// The attempt counts are not copied. The budget is per stage and per
// run (the contract, clause C5): the new run starts with a fresh
// budget, so a stage that spent its whole budget in the prior run
// runs again in this one.
//
// The copy replaces the destination: the destination's rows are
// dropped first, so copying twice leaves the same state rather than
// doubling it. One transaction, so a reader never sees half a copy.
func (s *Store) CopyRunStageState(ctx context.Context, fromRunID, toRunID string) (int, error) {
	if fromRunID == "" || toRunID == "" {
		return 0, fmt.Errorf("store: CopyRunStageState: empty run id")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("store: begin stage state copy tx: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful commit
	if _, err := tx.ExecContext(ctx, `DELETE FROM run_stage_state WHERE run_id = $1`, toRunID); err != nil {
		return 0, fmt.Errorf("store: clear stage state copy target: %w", err)
	}
	// The attempt counts are not copied. The budget is per stage and
	// per run (the contract, clause C5): a new run starts with a
	// fresh budget, and a stage that spent its whole budget in the
	// prior run must run again in this one.
	res, err := tx.ExecContext(ctx, `
		INSERT INTO run_stage_state (run_id, scope, stage, status, attempts, updated_at)
		SELECT $1, scope, stage, status, 0, $3
		FROM run_stage_state
		WHERE run_id = $2
		ON CONFLICT(run_id, scope, stage) DO UPDATE SET
			status     = excluded.status,
			attempts   = excluded.attempts,
			updated_at = excluded.updated_at
	`, toRunID, fromRunID, time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		return 0, fmt.Errorf("store: copy run stage state: %w", err)
	}
	copied := 0
	if res != nil {
		if n, err := res.RowsAffected(); err == nil {
			copied = int(n)
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("store: commit stage state copy: %w", err)
	}
	return copied, nil
}
func scanRunStageState(r rowScanner) (RunStageState, error) {
	var (
		st       RunStageState
		updated  string
		attempts sql.NullInt64
	)
	if err := r.Scan(&st.RunID, &st.Scope, &st.Stage, &st.Status, &attempts, &updated); err != nil {
		return RunStageState{}, err
	}
	if attempts.Valid {
		st.Attempts = int(attempts.Int64)
	}
	if t, err := time.Parse(time.RFC3339Nano, updated); err == nil {
		st.UpdatedAt = t
	}
	return st, nil
}
