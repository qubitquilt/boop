package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"time"
)

// RunEventInput contains only symbolic metadata and artifact identifiers.
// Each status transition gets a new EventID and retains the same SpanID.
type RunEventInput struct {
	EventID          string   `json:"event_id"`
	SpanID           string   `json:"span_id"`
	ParentSpanID     *string  `json:"parent_span_id,omitempty"`
	Kind             string   `json:"kind"`
	Status           string   `json:"status"`
	Scope            string   `json:"scope"`
	Stage            string   `json:"stage"`
	Name             string   `json:"name"`
	Model            *string  `json:"model,omitempty"`
	InputTokens      *int64   `json:"input_tokens,omitempty"`
	OutputTokens     *int64   `json:"output_tokens,omitempty"`
	CostUSD          *float64 `json:"cost_usd,omitempty"`
	DurationMS       *int64   `json:"duration_ms,omitempty"`
	ArtifactKind     *string  `json:"artifact_kind,omitempty"`
	ArtifactFilename *string  `json:"artifact_filename,omitempty"`
}

type RunEvent struct {
	RunEventInput
	Sequence   int64     `json:"sequence"`
	RecordedAt time.Time `json:"recorded_at"`
}

type RunEventPage struct {
	RunID      string     `json:"run_id"`
	Events     []RunEvent `json:"events"`
	NextCursor int64      `json:"next_cursor"`
	HasMore    bool       `json:"has_more"`
}

// ErrRunEventConflict means an event ID was reused for different metadata.
var ErrRunEventConflict = errors.New("run event ID already has different metadata")

// AppendRunEvents serializes writers on the parent row before allocating
// sequence numbers. This makes sequence order match commit visibility and
// prevents a reader from advancing past a concurrently uncommitted event.
func (s *Store) AppendRunEvents(ctx context.Context, runID string, events []RunEventInput) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin run events: %w", err)
	}
	defer tx.Rollback()

	var lockedID string
	if err := tx.QueryRowContext(ctx, `SELECT id FROM runs WHERE id = $1 FOR UPDATE`, runID).Scan(&lockedID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrUnknownRun
		}
		return fmt.Errorf("store: lock run for events: %w", err)
	}
	var sequence int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(sequence), 0) FROM run_events WHERE run_id = $1`, runID).Scan(&sequence); err != nil {
		return fmt.Errorf("store: last run event: %w", err)
	}
	if len(events) > 0 {
		// Fetch existing IDs in one round trip. Reuse with different metadata
		// fails the entire batch, including duplicates within this batch.
		args := []any{runID}
		var placeholders []string
		for _, event := range events {
			args = append(args, event.EventID)
			placeholders = append(placeholders, fmt.Sprintf("$%d", len(args)))
		}
		rows, err := tx.QueryContext(ctx, `SELECT event_id, span_id, parent_span_id, kind, status, scope, stage, name,
			model, input_tokens, output_tokens, cost_usd, duration_ms, artifact_kind, artifact_filename
			FROM run_events WHERE run_id = $1 AND event_id IN (`+strings.Join(placeholders, ",")+`)`, args...)
		if err != nil {
			return fmt.Errorf("store: check run events: %w", err)
		}
		seen := make(map[string]RunEventInput, len(events))
		for rows.Next() {
			var e RunEventInput
			if err := rows.Scan(&e.EventID, &e.SpanID, &e.ParentSpanID, &e.Kind, &e.Status, &e.Scope,
				&e.Stage, &e.Name, &e.Model, &e.InputTokens, &e.OutputTokens, &e.CostUSD,
				&e.DurationMS, &e.ArtifactKind, &e.ArtifactFilename); err != nil {
				rows.Close()
				return fmt.Errorf("store: scan existing run event: %w", err)
			}
			seen[e.EventID] = e
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return fmt.Errorf("store: read existing run events: %w", err)
		}
		if err := rows.Close(); err != nil {
			return fmt.Errorf("store: close existing run events: %w", err)
		}
		var values []string
		args = nil
		for _, event := range events {
			if previous, ok := seen[event.EventID]; ok {
				if !reflect.DeepEqual(previous, event) {
					return ErrRunEventConflict
				}
				continue
			}
			seen[event.EventID] = event
			sequence++
			start := len(args)
			args = append(args, runID, sequence, event.EventID, event.SpanID, event.ParentSpanID, event.Kind,
				event.Status, event.Scope, event.Stage, event.Name, event.Model, event.InputTokens,
				event.OutputTokens, event.CostUSD, event.DurationMS, event.ArtifactKind, event.ArtifactFilename)
			var group []string
			for i := 1; i <= 17; i++ {
				group = append(group, fmt.Sprintf("$%d", start+i))
			}
			values = append(values, "("+strings.Join(group, ",")+")")
		}
		if len(values) > 0 {
			if _, err := tx.ExecContext(ctx, `INSERT INTO run_events
				(run_id, sequence, event_id, span_id, parent_span_id, kind, status, scope, stage, name,
				model, input_tokens, output_tokens, cost_usd, duration_ms, artifact_kind, artifact_filename)
				VALUES `+strings.Join(values, ","), args...); err != nil {
				return fmt.Errorf("store: insert run events: %w", err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit run events: %w", err)
	}
	return nil
}

// ListRunEvents reads an ordered page and checks run existence in the same
// snapshot, so a nonexistent run never masquerades as an empty event stream.
func (s *Store) ListRunEvents(ctx context.Context, runID string, after int64, limit int) (RunEventPage, error) {
	page := RunEventPage{RunID: runID, Events: []RunEvent{}, NextCursor: after}
	if after < 0 || limit < 1 || limit > 200 {
		return page, fmt.Errorf("store: invalid run event page")
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return page, fmt.Errorf("store: begin run event read: %w", err)
	}
	defer tx.Rollback()
	var exists bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM runs WHERE id = $1)`, runID).Scan(&exists); err != nil {
		return page, fmt.Errorf("store: check run: %w", err)
	}
	if !exists {
		return page, ErrUnknownRun
	}
	rows, err := tx.QueryContext(ctx, `SELECT sequence, event_id, span_id, parent_span_id, kind, status,
		scope, stage, name, model, input_tokens, output_tokens, cost_usd, duration_ms,
		artifact_kind, artifact_filename, recorded_at
		FROM run_events WHERE run_id = $1 AND sequence > $2 ORDER BY sequence LIMIT $3`, runID, after, limit+1)
	if err != nil {
		return page, fmt.Errorf("store: list run events: %w", err)
	}
	for rows.Next() {
		var e RunEvent
		if err := rows.Scan(&e.Sequence, &e.EventID, &e.SpanID, &e.ParentSpanID, &e.Kind,
			&e.Status, &e.Scope, &e.Stage, &e.Name, &e.Model, &e.InputTokens, &e.OutputTokens,
			&e.CostUSD, &e.DurationMS, &e.ArtifactKind, &e.ArtifactFilename, &e.RecordedAt); err != nil {
			rows.Close()
			return page, fmt.Errorf("store: scan run event: %w", err)
		}
		if len(page.Events) == limit {
			page.HasMore = true
			break
		}
		page.Events = append(page.Events, e)
		page.NextCursor = e.Sequence
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return page, fmt.Errorf("store: read run events: %w", err)
	}
	if err := rows.Close(); err != nil {
		return page, fmt.Errorf("store: close run events: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return page, fmt.Errorf("store: finish run event read: %w", err)
	}
	return page, nil
}
