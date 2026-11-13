package store

// #1005: append-only stage events and their projection.
//
// run_stage_events is the durable record of what a stage did. A row is
// appended, never updated. run_stage_state is the projection the runner
// reads back on start: for each (run, scope, stage) it carries the status
// and retry budget the event stream implies.
//
// The projection keeps BOOP-370's shape and BOOP-373's budget rule. A
// terminal outcome is never erased by a later non-terminal event, a stage
// that stays terminal keeps its count, and an event that changes neither
// status nor count is not appended at all, so a whole-state write does not
// grow the stream with every already-passed stage.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/google/uuid"
)

// Stage event statuses. `retrying` is an event-only answer: the
// projection has no retrying state, so it maps to running.
const (
	StageEventRunning  = "running"
	StageEventRetrying = "retrying"
	StageEventPassed   = "passed"
	StageEventFailed   = "failed"
)

func validStageEventStatus(status string) bool {
	switch status {
	case StageEventRunning, StageEventRetrying, StageEventPassed, StageEventFailed:
		return true
	}
	return false
}

// RunStageEvent is one append-only row in run_stage_events.
type RunStageEvent struct {
	ID         int64     `json:"id"`
	RunID      string    `json:"run_id"`
	Attempt    int       `json:"attempt"`
	EventID    string    `json:"event_id"`
	Scope      string    `json:"scope"`
	Stage      string    `json:"stage"`
	Status     string    `json:"status"`
	Attempts   int       `json:"attempts"`
	RecordedAt time.Time `json:"recorded_at"`
}

// StageEventInput is what a caller appends. Attempts is a pointer so
// "no count reported" keeps the projected count instead of resetting it.
type StageEventInput struct {
	EventID  string
	Scope    string
	Stage    string
	Status   string
	Attempts *int
}

// AppendRunStageEvents appends a batch of stage events and projects
// them into run_stage_state in one transaction. A duplicate event id is
// idempotent: the stream is at-least-once, and a retry must not double
// the projection.
func (s *Store) AppendRunStageEvents(ctx context.Context, runID string, attempt int, events []StageEventInput) error {
	if runID == "" {
		return errors.New("store: AppendRunStageEvents: empty run_id")
	}
	if attempt < 0 {
		return errors.New("store: AppendRunStageEvents: attempt must not be negative")
	}
	if len(events) == 0 {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin stage events: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful commit
	if err := lockRunTx(ctx, tx, runID); err != nil {
		return err
	}
	for _, event := range events {
		if event.Stage == "" {
			return errors.New("store: AppendRunStageEvents: empty stage")
		}
		if !validStageEventStatus(event.Status) {
			return fmt.Errorf("store: AppendRunStageEvents: unknown status %q", event.Status)
		}
		eventID := event.EventID
		if eventID == "" {
			eventID = uuid.NewString()
		}
		inserted, err := insertStageEventTx(ctx, tx, runID, attempt, eventID, event)
		if err != nil {
			return err
		}
		if !inserted {
			continue
		}
		if err := projectStageEventTx(ctx, tx, runID, event.Scope, event.Stage, event.Status, event.Attempts); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit stage events: %w", err)
	}
	return nil
}

// applyStageStateUpdates appends a stage event only when an update changes
// the projection, then writes the projection. The legacy single-row and
// batch APIs go through here too, with attempt 0 for a caller that does
// not name one.
func (s *Store) applyStageStateUpdates(ctx context.Context, runID string, attempt int, upds []StageStateUpdate) error {
	if runID == "" {
		return fmt.Errorf("store: stage state: empty run_id")
	}
	if attempt < 0 {
		return errors.New("store: stage state: attempt must not be negative")
	}
	if len(upds) == 0 {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin stage state tx: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful commit
	// The run row is not locked here on purpose: the stage-event insert
	// carries the run foreign key, so an unknown run still fails the
	// write with the foreign-key error this endpoint has always returned.
	// A row that does exist is locked by the projection's own upsert.
	for _, upd := range upds {
		if upd.Stage == "" {
			return fmt.Errorf("store: stage state: empty stage")
		}
		status := upd.Status
		if status == "" {
			status = StageStatePassed
		}
		if !validStageStatus(status) {
			return fmt.Errorf("store: stage state: unknown status %q", status)
		}
		current, found, err := currentStageStateTx(ctx, tx, runID, upd.Scope, upd.Stage)
		if err != nil {
			return err
		}
		attempts := 0
		if found {
			attempts = current.Attempts
		}
		hasAttempts := upd.Attempts != nil
		if hasAttempts {
			attempts = *upd.Attempts
		}
		projectedStatus := status
		if found && terminalStageStatus(current.Status) && !terminalStageStatus(status) {
			projectedStatus = current.Status
		}
		if found && attempts < current.Attempts {
			attempts = current.Attempts
		}
		changed := !found || projectedStatus != current.Status || attempts != current.Attempts
		if !changed {
			continue
		}
		event := StageEventInput{
			Scope:    upd.Scope,
			Stage:    upd.Stage,
			Status:   status,
			Attempts: &attempts,
		}
		if _, err := insertStageEventTx(ctx, tx, runID, attempt, uuid.NewString(), event); err != nil {
			return err
		}
		if err := upsertStageStateTx(ctx, tx, runID, upd.Scope, upd.Stage, projectedStatus, attempts); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit stage state: %w", err)
	}
	return nil
}

// ListRunStageEvents returns the append-only stream for a run, oldest
// first.
func (s *Store) ListRunStageEvents(ctx context.Context, runID string) ([]RunStageEvent, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, run_id, attempt, event_id, scope, stage, status, attempts, recorded_at
		FROM run_stage_events WHERE run_id = $1 ORDER BY id ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list run stage events: %w", err)
	}
	defer rows.Close()
	var out []RunStageEvent
	for rows.Next() {
		event, err := scanRunStageEvent(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan run stage event: %w", err)
		}
		out = append(out, event)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: run stage event rows: %w", err)
	}
	return out, nil
}

// ProjectRunStageState folds the event stream into the same rows
// ListRunStageState serves. It exists so a test (or an operator) can
// prove the projection is derived from events rather than asserted
// alongside them.
func (s *Store) ProjectRunStageState(ctx context.Context, runID string) ([]RunStageState, error) {
	events, err := s.ListRunStageEvents(ctx, runID)
	if err != nil {
		return nil, err
	}
	return foldRunStageEvents(events), nil
}

func foldRunStageEvents(events []RunStageEvent) []RunStageState {
	byKey := map[string]RunStageState{}
	order := []string{}
	for _, event := range events {
		key := event.Scope + "/" + event.Stage
		current, found := byKey[key]
		status, attempts, changed := applyProjectionEvent(current, found, event.Status, event.Attempts)
		if !changed {
			continue
		}
		if !found {
			order = append(order, key)
		}
		byKey[key] = RunStageState{
			RunID:     event.RunID,
			Scope:     event.Scope,
			Stage:     event.Stage,
			Status:    status,
			Attempts:  attempts,
			UpdatedAt: event.RecordedAt,
		}
	}
	sort.Strings(order)
	out := make([]RunStageState, 0, len(order))
	for _, key := range order {
		out = append(out, byKey[key])
	}
	return out
}

func applyProjectionEvent(current RunStageState, found bool, eventStatus string, attempts int) (string, int, bool) {
	status := eventStatus
	if status == StageEventRetrying {
		status = StageStateRunning
	}
	if !found {
		return status, attempts, true
	}
	projectedStatus := status
	if terminalStageStatus(current.Status) && !terminalStageStatus(status) {
		projectedStatus = current.Status
	}
	if attempts < current.Attempts {
		attempts = current.Attempts
	}
	changed := projectedStatus != current.Status || attempts != current.Attempts
	return projectedStatus, attempts, changed
}

func terminalStageStatus(status string) bool {
	return status == StageStatePassed || status == StageStateFailed
}

func lockRunTx(ctx context.Context, tx *sql.Tx, runID string) error {
	var locked string
	if err := tx.QueryRowContext(ctx, `SELECT id FROM runs WHERE id = $1 FOR UPDATE`, runID).Scan(&locked); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrUnknownRun
		}
		return fmt.Errorf("store: lock run: %w", err)
	}
	return nil
}

func currentStageStateTx(ctx context.Context, tx *sql.Tx, runID, scope, stage string) (RunStageState, bool, error) {
	row, err := scanRunStageState(tx.QueryRowContext(ctx, `
		SELECT run_id, scope, stage, status, attempts, updated_at
		FROM run_stage_state
		WHERE run_id = $1 AND scope = $2 AND stage = $3
		FOR UPDATE
	`, runID, scope, stage))
	if errors.Is(err, sql.ErrNoRows) {
		return RunStageState{}, false, nil
	}
	if err != nil {
		return RunStageState{}, false, fmt.Errorf("store: read stage state: %w", err)
	}
	return row, true, nil
}

func insertStageEventTx(ctx context.Context, tx *sql.Tx, runID string, attempt int, eventID string, event StageEventInput) (bool, error) {
	var attempts any
	if event.Attempts != nil {
		attempts = *event.Attempts
	}
	var id int64
	err := tx.QueryRowContext(ctx, `
		INSERT INTO run_stage_events (run_id, attempt, event_id, scope, stage, status, attempts)
		VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 0))
		ON CONFLICT (run_id, event_id) DO NOTHING
		RETURNING id
	`, runID, attempt, eventID, event.Scope, event.Stage, event.Status, attempts).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: insert stage event: %w", err)
	}
	return true, nil
}

func projectStageEventTx(ctx context.Context, tx *sql.Tx, runID, scope, stage, eventStatus string, attempts *int) error {
	current, found, err := currentStageStateTx(ctx, tx, runID, scope, stage)
	if err != nil {
		return err
	}
	count := 0
	if found {
		count = current.Attempts
	}
	if attempts != nil {
		count = *attempts
	}
	status, count, _ := applyProjectionEvent(current, found, eventStatus, count)
	if found && status == current.Status && count == current.Attempts {
		return nil
	}
	return upsertStageStateTx(ctx, tx, runID, scope, stage, status, count)
}

// upsertStageStateTx writes one projected row. The conflict rule is the
// one the table has always had, expressed in the statement so two writers
// racing on the same row cannot erase a terminal outcome: a terminal
// status always wins over a non-terminal one, and the attempt count never
// goes backwards (a retry budget that regressed would hand a stage
// attempts it already spent).
func upsertStageStateTx(ctx context.Context, tx *sql.Tx, runID, scope, stage, status string, attempts int) error {
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO run_stage_state (run_id, scope, stage, status, attempts, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (run_id, scope, stage) DO UPDATE SET
			status     = CASE
				WHEN run_stage_state.status IN ('passed', 'failed')
				     AND excluded.status NOT IN ('passed', 'failed')
				THEN run_stage_state.status
				ELSE excluded.status
			END,
			attempts   = GREATEST(run_stage_state.attempts, excluded.attempts),
			updated_at = excluded.updated_at
	`, runID, scope, stage, status, attempts, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		return fmt.Errorf("store: upsert stage state: %w", err)
	}
	return nil
}

func scanRunStageEvent(r rowScanner) (RunStageEvent, error) {
	var (
		event      RunStageEvent
		recordedAt string
	)
	if err := r.Scan(&event.ID, &event.RunID, &event.Attempt, &event.EventID,
		&event.Scope, &event.Stage, &event.Status, &event.Attempts, &recordedAt); err != nil {
		return RunStageEvent{}, err
	}
	if t, err := time.Parse(time.RFC3339Nano, recordedAt); err == nil {
		event.RecordedAt = t
	}
	return event, nil
}
