package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// Artifact is one row in the artifacts table (BOOP-18
// migration v11). The shape mirrors the v11 schema;
// size_bytes / sha256 are zero-valued defaults so the
// runner can upsert before the PUT response carries
// the sha256 back.
//
// The (RunID, Kind, S3Key) triple is the natural key:
// the runner presigned the PUT against (S3Key), the
// PUT URL is keyed on the same S3Key, and the dashboard
// lists the bucket by (RunID, Kind, S3Key) to render the
// run-detail page. The unique index on the triple makes
// re-POST idempotent.
type Artifact struct {
	ID        int64     `json:"id"`
	RunID     string    `json:"run_id"`
	Kind      string    `json:"kind"`
	S3Key     string    `json:"s3_key"`
	SizeBytes int64     `json:"size_bytes"`
	SHA256    string    `json:"sha256"`
	Uploaded  bool      `json:"uploaded"`
	CreatedAt time.Time `json:"created_at"`
	// BOOP-372: the stage that produced the artifact. Empty for a
	// run-level artifact (the diff, the summary, the run log).
	Stage string `json:"stage,omitempty"`
}

// RecordArtifact inserts (or updates, on re-POST) the
// artifact row keyed by (run_id, kind, s3_key). The
// runner's at-least-once re-delivery is the load-bearing
// reason this is an upsert rather than an insert: a
// network blip between the PUT and the index POST
// triggers a retry that lands on the same row.
//
// Idempotency: ON CONFLICT updates uploaded_at + size
// + sha256. The CreatedAt is preserved (it stays at
// first-write time) so the dashboard's "when was this
// artifact first captured" view is consistent across
// retries.
// ErrUnknownArtifact is the sentinel GetArtifact returns when no
// row matches the id.
var ErrUnknownArtifact = errors.New("store: unknown artifact")

// GetArtifact returns one artifact row by its id (BOOP-127: the
// id-keyed download route resolves exactly the row the caller
// named, instead of the first row matching a kind).
func (s *Store) GetArtifact(ctx context.Context, id int64) (Artifact, error) {
	if id <= 0 {
		return Artifact{}, ErrUnknownArtifact
	}
	var (
		a          Artifact
		uploadedAt sql.NullString
		createdAt  string
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT id, run_id, kind, s3_key, size_bytes, sha256, uploaded_at, created_at
		FROM artifacts
		WHERE id = $1
	`, id).Scan(&a.ID, &a.RunID, &a.Kind, &a.S3Key, &a.SizeBytes, &a.SHA256, &uploadedAt, &createdAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Artifact{}, ErrUnknownArtifact
		}
		return Artifact{}, fmt.Errorf("store: get artifact: %w", err)
	}
	// uploaded is derived, matching ListArtifacts: the schema
	// stores uploaded_at, and "uploaded" means that stamp exists.
	a.Uploaded = uploadedAt.Valid
	if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		a.CreatedAt = t
	} else {
		return Artifact{}, fmt.Errorf("store: get artifact: parse created_at: %w", err)
	}
	return a, nil
}

func (s *Store) RecordArtifact(ctx context.Context, a Artifact) error {
	if a.RunID == "" {
		return errors.New("store: RecordArtifact: empty run_id")
	}
	if a.Kind == "" {
		return errors.New("store: RecordArtifact: empty kind")
	}
	if a.S3Key == "" {
		return errors.New("store: RecordArtifact: empty s3_key")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	var uploadedAt sql.NullString
	if a.Uploaded {
		uploadedAt.String = now
		uploadedAt.Valid = true
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO artifacts (
			run_id, kind, s3_key,
			size_bytes, sha256,
			created_at, uploaded_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT(run_id, kind, s3_key) DO UPDATE SET
			size_bytes  = excluded.size_bytes,
			sha256      = excluded.sha256,
			uploaded_at = excluded.uploaded_at
	`,
		a.RunID, a.Kind, a.S3Key,
		a.SizeBytes, a.SHA256,
		now, uploadedAt,
	)
	if err != nil {
		return fmt.Errorf("store: record artifact: %w", err)
	}
	return nil
}

// RecordArtifactForStage records an artifact and links it to the
// stage that produced it, in one transaction.
//
// BOOP-372: the link is what makes a stage's artifacts readable as
// the stage's. Writing the two rows separately leaves a window where
// the artifact exists and the link does not, and a stage that did
// produce artifacts then reads back as an empty list. One transaction
// closes the window.
func (s *Store) RecordArtifactForStage(ctx context.Context, a Artifact, stage *RunStageArtifact) error {
	if stage == nil {
		return s.RecordArtifact(ctx, a)
	}
	if a.RunID == "" {
		return errors.New("store: RecordArtifactForStage: empty run_id")
	}
	if a.Kind == "" {
		return errors.New("store: RecordArtifactForStage: empty kind")
	}
	if a.S3Key == "" {
		return errors.New("store: RecordArtifactForStage: empty s3_key")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin artifact tx: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful commit
	now := time.Now().UTC().Format(time.RFC3339Nano)
	var uploadedAt sql.NullString
	if a.Uploaded {
		uploadedAt.String = now
		uploadedAt.Valid = true
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO artifacts (
			run_id, kind, s3_key,
			size_bytes, sha256,
			created_at, uploaded_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT(run_id, kind, s3_key) DO UPDATE SET
			size_bytes  = excluded.size_bytes,
			sha256      = excluded.sha256,
			uploaded_at = excluded.uploaded_at
	`,
		a.RunID, a.Kind, a.S3Key,
		a.SizeBytes, a.SHA256,
		now, uploadedAt,
	); err != nil {
		return fmt.Errorf("store: record artifact: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO run_stage_artifacts (run_id, scope, stage, kind, s3_key, created_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT(run_id, scope, stage, kind, s3_key) DO NOTHING
	`,
		stage.RunID, stage.Scope, stage.Stage, stage.Kind, stage.S3Key, now,
	); err != nil {
		return fmt.Errorf("store: link stage artifact: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit artifact: %w", err)
	}
	return nil
}

// ListArtifacts returns every artifact row for a
// run, ordered by (kind, created_at). The dashboard's
// run-detail page (BOOP-38) renders this directly.
func (s *Store) ListArtifacts(ctx context.Context, runID string) ([]Artifact, error) {
	// BOOP-372: the LEFT JOIN carries the stage that produced the
	// artifact. A run-level artifact (the diff, the summary, the
	// run log) has no stage, and the join keeps it.
	rows, err := s.db.QueryContext(ctx, `
		SELECT a.id, a.run_id, a.kind, a.s3_key,
			a.size_bytes, a.sha256,
			a.uploaded_at, a.created_at,
			COALESCE((
				SELECT sa.stage FROM run_stage_artifacts sa
				WHERE sa.run_id = a.run_id
				  AND sa.s3_key = a.s3_key
				ORDER BY sa.created_at ASC
				LIMIT 1
			), '')
		FROM artifacts a
		WHERE a.run_id = $1
		ORDER BY a.kind ASC, a.created_at ASC
	`, runID)
	if err != nil {
		return nil, fmt.Errorf("store: list artifacts: %w", err)
	}
	defer rows.Close()
	var out []Artifact
	for rows.Next() {
		var a Artifact
		var uploadedAt sql.NullString
		var createdAt string
		if err := rows.Scan(&a.ID, &a.RunID, &a.Kind, &a.S3Key,
			&a.SizeBytes, &a.SHA256,
			&uploadedAt, &createdAt, &a.Stage); err != nil {
			return nil, fmt.Errorf("store: scan artifact: %w", err)
		}
		a.Uploaded = uploadedAt.Valid
		if t, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
			a.CreatedAt = t
		}
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list artifacts rows: %w", err)
	}
	return out, nil
}
