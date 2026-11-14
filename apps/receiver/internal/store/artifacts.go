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
	// BOOP-413: the scope of the stage that produced the artifact —
	// the macro stage a sub-stage lives in. Empty for a macro stage
	// and for a run-level artifact. The timeline keys a stage row by
	// (scope, stage), so the artifact carries both halves of the key
	// or a sub-stage row matches nothing.
	Scope string `json:"scope,omitempty"`
	// #1007: the tenant that owns the blob and the Object Lock
	// retain-until the receiver applied at presign time. Both feed
	// the blob_retention ledger and stay off the wire: the artifact
	// response is already tenant-scoped, and tenant_id must never
	// appear on a tenant surface.
	TenantID    string    `json:"-"`
	RetainUntil time.Time `json:"-"`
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

// insertArtifact is the one row upsert both writers run:
// RecordArtifact (a row on its own) and RecordArtifactForStage
// (the row and its link in one transaction). One insert, or the two
// copies drift exactly the way the link insert did (PR #710 review
// F1).
func insertArtifact(ctx context.Context, db execer, a Artifact, now string, uploadedAt sql.NullString) error {
	if _, err := db.ExecContext(ctx, `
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
	// #1007: the retention ledger lands in the same statement scope as
	// the artifact row, so an indexed artifact always has a sweep row.
	// A caller that does not know the retain-until (a test seed, a
	// backfill) leaves it zero and only the artifact row is written.
	if err := insertBlobRetention(ctx, db, a, now); err != nil {
		return err
	}
	return nil
}

// GetArtifact returns one artifact row by its id (BOOP-127: the
// id-keyed download route resolves exactly the row the caller
// named, instead of the first row matching a kind).
//
// The stage and its scope come from the run_stage_artifacts link,
// the same lateral join ListArtifacts runs, so the by-id read
// carries the same (scope, stage) pair the list read does — a
// linked sub-stage artifact must not read back as a run-level one
// just because the caller asked by id (PR #710 review O1).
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
		SELECT a.id, a.run_id, a.kind, a.s3_key, a.size_bytes, a.sha256,
			a.uploaded_at, a.created_at,
			COALESCE(sa.stage, ''), COALESCE(sa.scope, '')
		FROM artifacts a
		LEFT JOIN LATERAL (
			SELECT sa.stage, sa.scope FROM run_stage_artifacts sa
			WHERE sa.run_id = a.run_id
			  AND sa.kind = a.kind
			  AND sa.s3_key = a.s3_key
			ORDER BY sa.created_at ASC
			LIMIT 1
		) sa ON TRUE
		WHERE a.id = $1
	`, id).Scan(&a.ID, &a.RunID, &a.Kind, &a.S3Key, &a.SizeBytes, &a.SHA256,
		&uploadedAt, &createdAt, &a.Stage, &a.Scope)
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
	// #1007: the artifact row and its blob-retention ledger row land
	// together. A run-level artifact (Stage == "") reaches here through
	// RecordArtifactForStage, so this path must be transactional too or
	// a crash between the two inserts leaves an object with no sweep
	// row.
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin artifact tx: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful commit
	if err := insertArtifact(ctx, tx, a, now, uploadedAt); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit artifact: %w", err)
	}
	return nil
}

// RecordArtifactForStage records an artifact and, when the artifact
// names the stage that produced it, links it to that stage in one
// transaction.
//
// The link is read from the same struct as the row: the (scope,
// stage, kind, s3 key) the link is keyed on are the artifact's own
// fields, so the key cannot disagree with the row it links. (BOOP-413,
// PR #605 F3: the link fields used to arrive as a second struct
// nothing reconciled with the artifact.)
//
// BOOP-372: the link is what makes a stage's artifacts readable as
// the stage's. Writing the two rows separately leaves a window where
// the artifact exists and the link does not, and a stage that did
// produce artifacts then reads back as an empty list. One transaction
// closes the window.
func (s *Store) RecordArtifactForStage(ctx context.Context, a Artifact) error {
	if a.Stage == "" {
		// A run-level artifact (the diff, the summary, the run log)
		// links to no stage.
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
	if err := insertArtifact(ctx, tx, a, now, uploadedAt); err != nil {
		return err
	}
	if err := insertRunStageArtifact(ctx, tx, RunStageArtifact{
		RunID: a.RunID,
		Scope: a.Scope,
		Stage: a.Stage,
		Kind:  a.Kind,
		S3Key: a.S3Key,
	}); err != nil {
		return err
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
	// The stage — and its scope — come from the run_stage_artifacts
	// link, read as a LEFT JOIN LATERAL so one artifact still yields
	// one row. The link row selected is the FIRST link for the
	// artifact keyed on (run_id, kind, s3_key), earliest created_at:
	// a re-POST of the same artifact upserts one link row, so first is
	// "the" link. A second link for the same artifact key is
	// representable — the row upsert keys on (run_id, kind, s3_key)
	// while the link upsert keys on (run_id, scope, stage, kind,
	// s3_key), so a re-POST under a different (scope, stage) lands
	// beside the first — and this read keeps serving the earliest one.
	// A run-level artifact (the diff, the summary, the run log) has no
	// link, and the lateral join keeps it with an empty scope and
	// stage (BOOP-372; the scope half is BOOP-413 — the timeline keys
	// a stage row by (scope, stage), so the artifact carries both
	// halves of the key).
	rows, err := s.db.QueryContext(ctx, `
		SELECT a.id, a.run_id, a.kind, a.s3_key,
			a.size_bytes, a.sha256,
			a.uploaded_at, a.created_at,
			COALESCE(sa.stage, ''), COALESCE(sa.scope, '')
		FROM artifacts a
		LEFT JOIN LATERAL (
			SELECT sa.stage, sa.scope
			FROM run_stage_artifacts sa
			WHERE sa.run_id = a.run_id
			  AND sa.kind = a.kind
			  AND sa.s3_key = a.s3_key
			ORDER BY sa.created_at ASC
			LIMIT 1
		) sa ON TRUE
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
			&uploadedAt, &createdAt, &a.Stage, &a.Scope); err != nil {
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
