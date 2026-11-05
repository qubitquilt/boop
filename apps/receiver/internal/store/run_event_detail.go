package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

const RunSpanTransitionLimit = 128

var ErrRunSpanTooLarge = errors.New("run span has too many transitions")

// RunSpanTransition carries only the fields needed to resolve an exact detail
// reference. All transitions are read, not just the latest page of events.
type RunSpanTransition struct {
	Sequence                           int64
	SpanID, Kind, Status, Scope, Stage string
	ArtifactKind, ArtifactFilename     *string
}

func (s *Store) ListRunSpanTransitions(ctx context.Context, runID, spanID string) ([]RunSpanTransition, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT sequence, span_id, kind, status,
		scope, stage, artifact_kind, artifact_filename FROM run_events
		WHERE run_id = $1 AND span_id = $2 ORDER BY sequence LIMIT $3`, runID, spanID, RunSpanTransitionLimit+1)
	if err != nil {
		return nil, fmt.Errorf("store: read span transitions: %w", err)
	}
	defer rows.Close()
	var out []RunSpanTransition
	for rows.Next() {
		var e RunSpanTransition
		if err := rows.Scan(&e.Sequence, &e.SpanID, &e.Kind, &e.Status, &e.Scope, &e.Stage, &e.ArtifactKind, &e.ArtifactFilename); err != nil {
			return nil, fmt.Errorf("store: scan span transition: %w", err)
		}
		out = append(out, e)
		if len(out) > RunSpanTransitionLimit {
			return nil, ErrRunSpanTooLarge
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: read span transition rows: %w", err)
	}
	return out, nil
}

// FindRunEventArtifacts matches an exact event reference and stage link. It
// returns at most two rows: two means ambiguous and must never be resolved by
// timestamps or row order. No caller-supplied object key reaches this query.
func (s *Store) FindRunEventArtifacts(ctx context.Context, runID, kind, filename, scope, stage string) ([]Artifact, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT a.id, a.run_id, a.kind, a.s3_key, a.size_bytes, a.uploaded_at
		FROM artifacts a WHERE a.run_id = $1 AND a.kind = $2
		AND (a.s3_key = $3 OR right(a.s3_key, length($3) + 1) = '/' || $3)
		AND EXISTS (SELECT 1 FROM run_stage_artifacts sa
			WHERE sa.run_id = a.run_id AND sa.kind = a.kind AND sa.s3_key = a.s3_key
			AND sa.scope = $4 AND sa.stage = $5)
		LIMIT 2`, runID, kind, filename, scope, stage)
	if err != nil {
		return nil, fmt.Errorf("store: read span artifact: %w", err)
	}
	defer rows.Close()
	var out []Artifact
	for rows.Next() {
		a := Artifact{Scope: scope, Stage: stage}
		var uploaded sql.NullString
		if err := rows.Scan(&a.ID, &a.RunID, &a.Kind, &a.S3Key, &a.SizeBytes, &uploaded); err != nil {
			return nil, fmt.Errorf("store: scan span artifact: %w", err)
		}
		a.Uploaded = uploaded.Valid
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: read span artifact rows: %w", err)
	}
	return out, nil
}
