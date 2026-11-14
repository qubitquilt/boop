package store

// #1007: the blob-retention ledger.
//
// Object Lock in Compliance mode is a floor, not a schedule: a blob
// cannot be deleted before its retain-until date, and nothing deletes
// it afterwards unless something remembers the key. This table is that
// memory. One row per indexed artifact records the tenant, the run, the
// key, the digest, the size and the retain-until the receiver applied
// at presign time.
//
// The row intentionally has no foreign key to `runs`. Run history is
// pruned at 365 days; a tenant may keep a blob longer than that, and
// the sweep must still find it. Deleting the object flips the row to
// `tombstoned` instead of removing it, so the receiver can document
// what was retained and when it was removed without keeping the bytes.
//
// Identity stays run/tenant-scoped. The key is unique, but it is not
// content-addressed, and sha256 is stored as metadata with no index and
// no dedupe — another tenant storing identical bytes is never
// discoverable from a digest or a shared object.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// BlobState is the lifecycle of one tracked object.
const (
	BlobStateLive       = "live"
	BlobStateTombstoned = "tombstoned"
)

// BlobRetention is one row in blob_retention.
type BlobRetention struct {
	ID             int64      `json:"id"`
	TenantID       string     `json:"tenant_id"`
	RunID          string     `json:"run_id"`
	Kind           string     `json:"kind"`
	S3Key          string     `json:"s3_key"`
	SHA256         string     `json:"sha256"`
	SizeBytes      int64      `json:"size_bytes"`
	RetainUntil    time.Time  `json:"retain_until"`
	State          string     `json:"state"`
	CreatedAt      time.Time  `json:"created_at"`
	DeletedAt      *time.Time `json:"deleted_at,omitempty"`
	DeleteAttempts int        `json:"delete_attempts"`
	LastAttemptAt  *time.Time `json:"last_attempt_at,omitempty"`
}

// insertBlobRetention writes the ledger row for an artifact. It is a
// no-op when the caller did not resolve a retain-until (a seed or a
// backfill), and an upsert on s3_key so a re-upload of the same key
// revives a previously tombstoned row.
func insertBlobRetention(ctx context.Context, db execer, a Artifact, now string) error {
	if a.RetainUntil.IsZero() {
		return nil
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO blob_retention (
			tenant_id, run_id, kind, s3_key, sha256, size_bytes,
			retain_until, state, created_at, deleted_at
		) VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', $8, NULL)
		ON CONFLICT (s3_key) DO UPDATE SET
			tenant_id    = excluded.tenant_id,
			run_id       = excluded.run_id,
			kind         = excluded.kind,
			sha256       = excluded.sha256,
			size_bytes   = excluded.size_bytes,
			retain_until = excluded.retain_until,
			state        = 'live',
			deleted_at   = NULL
	`,
		a.TenantID, a.RunID, a.Kind, a.S3Key, a.SHA256, a.SizeBytes,
		a.RetainUntil.UTC(), now,
	); err != nil {
		return fmt.Errorf("store: record blob retention: %w", err)
	}
	return nil
}

// ListDueBlobDeletions returns live objects whose retain-until has
// passed, oldest first. The caller deletes the object and then calls
// MarkBlobTombstoned. A limit keeps one tick bounded; the next tick
// continues where this one stopped.
func (s *Store) ListDueBlobDeletions(ctx context.Context, now time.Time, limit int) ([]BlobRetention, error) {
	return s.listDueBlobs(ctx, "", now, limit)
}

// ListDueTenantBlobDeletions is the same read scoped to one tenant, for
// the offboard path: it can delete what is already beyond the lock
// without touching anything another tenant owns.
func (s *Store) ListDueTenantBlobDeletions(ctx context.Context, tenantID string, now time.Time, limit int) ([]BlobRetention, error) {
	if tenantID == "" {
		return nil, nil
	}
	return s.listDueBlobs(ctx, tenantID, now, limit)
}

func (s *Store) listDueBlobs(ctx context.Context, tenantID string, now time.Time, limit int) ([]BlobRetention, error) {
	if s == nil || s.db == nil {
		return nil, fmt.Errorf("store: nil")
	}
	if limit <= 0 {
		limit = 200
	}
	query := `
		SELECT id, tenant_id, run_id, kind, s3_key, sha256, size_bytes,
			retain_until, state, created_at, deleted_at,
			delete_attempts, last_attempt_at
		FROM blob_retention
		WHERE state = 'live' AND retain_until <= $1`
	args := []any{now.UTC()}
	if tenantID != "" {
		query += ` AND tenant_id = $2`
		args = append(args, tenantID)
	}
	// Rows that just failed move to the back of the queue. Without the
	// last_attempt_at ordering, a batch of permanently failing rows
	// (a legacy backfill with a shorter expiry than the real lock, for
	// example) would be selected first on every tick and every later
	// due row would starve.
	query += ` ORDER BY last_attempt_at ASC NULLS FIRST, retain_until ASC, id ASC LIMIT $` + fmt.Sprint(len(args)+1)
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list due blobs: %w", err)
	}
	defer rows.Close()
	return scanBlobRetention(rows)
}

// ErrUnknownBlobRetention is returned when no ledger row matches a key.
var ErrUnknownBlobRetention = errors.New("store: unknown blob retention")

// GetBlobRetention returns the ledger row for one object key. The tests
// and the operator runbook use it to inspect a tombstone after a sweep.
func (s *Store) GetBlobRetention(ctx context.Context, s3Key string) (BlobRetention, error) {
	if s == nil || s.db == nil {
		return BlobRetention{}, fmt.Errorf("store: nil")
	}
	if s3Key == "" {
		return BlobRetention{}, ErrUnknownBlobRetention
	}
	var (
		b         BlobRetention
		retain    time.Time
		created   time.Time
		deletedAt sql.NullTime
		lastTry   sql.NullTime
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT id, tenant_id, run_id, kind, s3_key, sha256, size_bytes,
			retain_until, state, created_at, deleted_at,
			delete_attempts, last_attempt_at
		FROM blob_retention WHERE s3_key = $1
	`, s3Key).Scan(&b.ID, &b.TenantID, &b.RunID, &b.Kind, &b.S3Key,
		&b.SHA256, &b.SizeBytes, &retain, &b.State, &created, &deletedAt,
		&b.DeleteAttempts, &lastTry)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return BlobRetention{}, ErrUnknownBlobRetention
		}
		return BlobRetention{}, fmt.Errorf("store: get blob retention: %w", err)
	}
	b.RetainUntil = retain
	b.CreatedAt = created
	if deletedAt.Valid {
		t := deletedAt.Time
		b.DeletedAt = &t
	}
	if lastTry.Valid {
		t := lastTry.Time
		b.LastAttemptAt = &t
	}
	return b, nil
}

// MarkBlobTombstoned records that the object no longer exists. The row
// stays for the audit window; only its state changes. A key that is
// already tombstoned, or that has no row, is a no-op.
func (s *Store) MarkBlobTombstoned(ctx context.Context, s3Key string, now time.Time) error {
	if s == nil || s.db == nil {
		return fmt.Errorf("store: nil")
	}
	if s3Key == "" {
		return errors.New("store: mark blob tombstoned: empty s3 key")
	}
	if _, err := s.db.ExecContext(ctx, `
		UPDATE blob_retention
		SET state = 'tombstoned', deleted_at = $2
		WHERE s3_key = $1 AND state = 'live'
	`, s3Key, now.UTC()); err != nil {
		return fmt.Errorf("store: mark blob tombstoned: %w", err)
	}
	return nil
}

// MarkBlobDeleteAttemptFailed records a failed delete without changing
// the row's state. The next tick orders by last_attempt_at, so one bad
// row cannot monopolize the batch: it moves behind rows that have not
// been tried yet.
func (s *Store) MarkBlobDeleteAttemptFailed(ctx context.Context, s3Key string, now time.Time) error {
	if s == nil || s.db == nil {
		return fmt.Errorf("store: nil")
	}
	if s3Key == "" {
		return errors.New("store: mark blob delete failed: empty s3 key")
	}
	if _, err := s.db.ExecContext(ctx, `
		UPDATE blob_retention
		SET delete_attempts = delete_attempts + 1, last_attempt_at = $2
		WHERE s3_key = $1 AND state = 'live'
	`, s3Key, now.UTC()); err != nil {
		return fmt.Errorf("store: mark blob delete failed: %w", err)
	}
	return nil
}

// CountLockedTenantBlobs returns how many of a tenant's blobs are still
// inside their retain-until window. An expired blob that the sweep has
// not reached yet is not locked; it is due, and the sweep will delete it
// on this tick or the next. Offboard reports this number so its audit row
// does not overstate what Compliance is still holding.
func (s *Store) CountLockedTenantBlobs(ctx context.Context, tenantID string, now time.Time) (int64, error) {
	if s == nil || s.db == nil {
		return 0, fmt.Errorf("store: nil")
	}
	if tenantID == "" {
		return 0, nil
	}
	var n int64
	if err := s.db.QueryRowContext(ctx, `
		SELECT count(*) FROM blob_retention
		WHERE tenant_id = $1 AND state = 'live' AND retain_until > $2
	`, tenantID, now.UTC()).Scan(&n); err != nil {
		return 0, fmt.Errorf("store: count locked tenant blobs: %w", err)
	}
	return n, nil
}

// PruneBlobTombstones drops tombstones older than the run-retention
// window. The tombstone exists to document what was retained and when
// it was deleted; once the corresponding run history is gone, keeping
// the row longer serves no audit purpose.
func (s *Store) PruneBlobTombstones(ctx context.Context, retention time.Duration) (int64, error) {
	if s == nil || s.db == nil {
		return 0, fmt.Errorf("store: nil")
	}
	if retention <= 0 {
		retention = DefaultRetention
	}
	cutoff := time.Now().UTC().Add(-retention)
	res, err := s.db.ExecContext(ctx, `
		DELETE FROM blob_retention
		WHERE state = 'tombstoned' AND deleted_at IS NOT NULL AND deleted_at < $1
	`, cutoff)
	if err != nil {
		return 0, fmt.Errorf("store: prune blob tombstones: %w", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

func scanBlobRetention(rows *sql.Rows) ([]BlobRetention, error) {
	var out []BlobRetention
	for rows.Next() {
		var (
			b         BlobRetention
			retain    time.Time
			created   time.Time
			deletedAt sql.NullTime
			lastTry   sql.NullTime
		)
		if err := rows.Scan(&b.ID, &b.TenantID, &b.RunID, &b.Kind, &b.S3Key,
			&b.SHA256, &b.SizeBytes, &retain, &b.State, &created, &deletedAt,
			&b.DeleteAttempts, &lastTry); err != nil {
			return nil, fmt.Errorf("store: scan blob retention: %w", err)
		}
		b.RetainUntil = retain
		b.CreatedAt = created
		if deletedAt.Valid {
			t := deletedAt.Time
			b.DeletedAt = &t
		}
		if lastTry.Valid {
			t := lastTry.Time
			b.LastAttemptAt = &t
		}
		out = append(out, b)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: blob retention rows: %w", err)
	}
	return out, nil
}
