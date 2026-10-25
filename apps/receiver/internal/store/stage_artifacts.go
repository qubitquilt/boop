package store

// Stage-scoped artifact links (BOOP-372).
//
// The artifacts table says what a run produced: the object key, the
// kind, the size, the hash. It does not say which stage produced it.
//
// A stage is an observable entity on its own, so the link between the
// two is a row: this table says "this artifact belongs to this
// stage". The artifact stays where it is — the objects live in the
// bucket, the rows in the artifacts table — and this table is the
// index from a stage to what it produced.
//
// The link is upserted on (run_id, scope, stage, kind, s3_key), so a
// re-post of the same artifact does not duplicate the row. Scope is
// empty for a macro stage and names the macro stage for a sub-stage,
// the same key the durable stage state uses.

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// RunStageArtifact is one artifact a stage produced.
type RunStageArtifact struct {
	ID        int64     `json:"id"`
	RunID     string    `json:"run_id"`
	Scope     string    `json:"scope,omitempty"`
	Stage     string    `json:"stage"`
	Kind      string    `json:"kind"`
	S3Key     string    `json:"s3_key"`
	CreatedAt time.Time `json:"created_at"`
}

// linkExec is the subset of *sql.DB and *sql.Tx the link upsert runs
// through, so the standalone link writer and the artifact+link
// transaction share one insert instead of two copies that can drift.
type linkExec interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// insertRunStageArtifact is the one link upsert both writers run:
// LinkRunStageArtifact (a link on its own) and RecordArtifactForStage
// (the artifact row and its link in one transaction). A re-post of
// the same artifact is idempotent on (run_id, scope, stage, kind,
// s3_key).
func insertRunStageArtifact(ctx context.Context, db linkExec, a RunStageArtifact) error {
	if _, err := db.ExecContext(ctx, `
		INSERT INTO run_stage_artifacts (run_id, scope, stage, kind, s3_key, created_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT(run_id, scope, stage, kind, s3_key) DO NOTHING
	`,
		a.RunID, a.Scope, a.Stage, a.Kind, a.S3Key, time.Now().UTC().Format(time.RFC3339Nano),
	); err != nil {
		return fmt.Errorf("store: link run stage artifact: %w", err)
	}
	return nil
}

// LinkRunStageArtifact records that a stage produced an artifact.
//
// A stage that produced nothing links nothing: the link is the
// evidence, and an empty stage has none.
func (s *Store) LinkRunStageArtifact(ctx context.Context, a RunStageArtifact) error {
	if a.RunID == "" {
		return fmt.Errorf("store: LinkRunStageArtifact: empty run id")
	}
	if a.Stage == "" {
		return fmt.Errorf("store: LinkRunStageArtifact: empty stage")
	}
	if a.Kind == "" {
		return fmt.Errorf("store: LinkRunStageArtifact: empty kind")
	}
	if a.S3Key == "" {
		return fmt.Errorf("store: LinkRunStageArtifact: empty s3 key")
	}
	return insertRunStageArtifact(ctx, s.db, a)
}

// ListRunStageArtifacts returns every artifact link for a run,
// ordered by the stage they belong to.
func (s *Store) ListRunStageArtifacts(ctx context.Context, runID string) ([]RunStageArtifact, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, run_id, scope, stage, kind, s3_key, created_at
		FROM run_stage_artifacts
		WHERE run_id = $1
		ORDER BY scope ASC, stage ASC, kind ASC, s3_key ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list run stage artifacts: %w", err)
	}
	defer rows.Close()
	var out []RunStageArtifact
	for rows.Next() {
		var (
			a        RunStageArtifact
			created  string
		)
		if err := rows.Scan(&a.ID, &a.RunID, &a.Scope, &a.Stage, &a.Kind, &a.S3Key, &created); err != nil {
			return nil, fmt.Errorf("store: scan run stage artifact: %w", err)
		}
		if t, err := time.Parse(time.RFC3339Nano, created); err == nil {
			a.CreatedAt = t
		}
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: run stage artifact rows: %w", err)
	}
	return out, nil
}
