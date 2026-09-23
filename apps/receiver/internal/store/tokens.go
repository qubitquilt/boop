package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"time"
)

// dashboardTokenBytes is the entropy budget for a single
// dashboard token. 32 bytes (256 bits) is the GitHub PAT
// mint shape and gives 64 hex characters on the wire —
// long enough to be safe, short enough to be copy-pasted.
// The raw value never lands on disk; only the SHA-256
// digest (32 bytes) is stored.
const dashboardTokenBytes = 32

// DashboardToken is one row in the tenant_dashboard_tokens
// table. The raw token value is never returned by any
// read path; only label / created_at / last_used_at are
// safe to surface to the dashboard UI.
type DashboardToken struct {
	TenantID   string
	Label      string
	CreatedAt  time.Time
	LastUsedAt *time.Time
}

// MintDashboardToken generates a fresh 32-byte random
// token, stores SHA-256(raw) in tenant_dashboard_tokens,
// and returns the raw value to the caller exactly once.
//
// The caller is responsible for showing the raw value in a
// copy-to-clipboard modal and never asking for it again.
// This is the GitHub PAT mint shape — the store never
// persists the raw value, so a leak of the database does
// not leak the token itself.
//
// Two mint calls always produce distinct values: the
// random source is crypto/rand and the hash collision
// rate for a 256-bit digest is negligible.
func (s *Store) MintDashboardToken(ctx context.Context, tenantID, label string) (string, error) {
	if tenantID == "" {
		return "", errors.New("store: MintDashboardToken: empty tenant_id")
	}
	if label == "" {
		return "", errors.New("store: MintDashboardToken: empty label")
	}
	raw := make([]byte, dashboardTokenBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("store: read random: %w", err)
	}
	rawHex := hex.EncodeToString(raw)
	digest := sha256.Sum256(raw)
	now := time.Now().UTC()

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO tenant_dashboard_tokens
			(tenant_id, token_hash, label, created_at, last_used_at)
		VALUES ($1, $2, $3, $4, NULL)
	`, tenantID, digest[:], label, now.Format(time.RFC3339Nano))
	if err != nil {
		return "", fmt.Errorf("store: mint dashboard token: %w", err)
	}
	return rawHex, nil
}

// ValidateDashboardToken checks whether `raw` is a valid
// dashboard token for `tenantID`. On success it stamps
// last_used_at on the matching row so the dashboard's
// tokens page can show "last used" without a separate
// write path.
//
// The comparison is constant-time on the SHA-256 digest:
// we hash the raw value, look up rows by tenant_id, and
// constant-time-compare against each row's stored digest.
// A timing side-channel cannot leak the digest because
// every comparison runs in the same number of cycles
// regardless of where the bytes first differ.
//
// The hash-lookup pattern (fetch every row for the tenant,
// constant-time-compare in Go) is the right shape for
// small per-tenant token counts (a tenant has tens of
// tokens, not millions); the alternative — embedding the
// raw token in a SQL query — would expose the digest via
// query-log side channels.
//
// Returns true and stamps last_used_at on success.
// Returns false without error if the token does not match.
// Returns a non-nil error only on a database failure.
func (s *Store) ValidateDashboardToken(ctx context.Context, tenantID, raw string) (bool, error) {
	if tenantID == "" || raw == "" {
		return false, nil
	}
	rawBytes, err := hex.DecodeString(raw)
	if err != nil {
		// A malformed raw token is the caller's bug, not
		// a database failure. Surface as "not valid"
		// rather than 500 so the dashboard's auth
		// middleware can return a clean 401.
		return false, nil
	}
	digest := sha256.Sum256(rawBytes)

	rows, err := s.db.QueryContext(ctx, `
		SELECT token_hash FROM tenant_dashboard_tokens
		WHERE tenant_id = $1
	`, tenantID)
	if err != nil {
		return false, fmt.Errorf("store: list token digests: %w", err)
	}
	defer rows.Close()

	matched := false
	for rows.Next() {
		var stored []byte
		if err := rows.Scan(&stored); err != nil {
			return false, fmt.Errorf("store: scan token digest: %w", err)
		}
		if subtle.ConstantTimeCompare(stored, digest[:]) == 1 {
			matched = true
			// Don't break — a future composite-token
			// scheme may want to know how many rows
			// matched (today exactly one is the only
			// legal answer, since the digest is 256-bit).
		}
	}
	if err := rows.Err(); err != nil {
		return false, fmt.Errorf("store: token digests rows: %w", err)
	}

	if !matched {
		return false, nil
	}
	// Stamp last_used_at on the matching row. The unique
	// match is guaranteed by the digest being a 256-bit
	// value; we update by (tenant_id, token_hash) to avoid
	// an unnecessary round trip.
	if _, err := s.db.ExecContext(ctx, `
		UPDATE tenant_dashboard_tokens
		SET last_used_at = $1
		WHERE tenant_id = $2 AND token_hash = $3
	`, time.Now().UTC().Format(time.RFC3339Nano), tenantID, digest[:]); err != nil {
		return false, fmt.Errorf("store: stamp last_used_at: %w", err)
	}
	return true, nil
}

// RevokeDashboardToken removes the dashboard token whose
// SHA-256 digest matches `raw`. A missing token is a
// no-op: a double-revoke (operator clicks "revoke" twice)
// should not surface as an error.
//
// The caller passes the raw token (the value returned from
// MintDashboardToken), not the digest. The store re-hashes
// internally; the caller never sees the digest.
func (s *Store) RevokeDashboardToken(ctx context.Context, tenantID, raw string) error {
	if tenantID == "" || raw == "" {
		return errors.New("store: RevokeDashboardToken: empty tenant_id or raw")
	}
	rawBytes, err := hex.DecodeString(raw)
	if err != nil {
		// A malformed raw token from the caller is
		// treated as "already revoked" — no row to
		// delete.
		return nil
	}
	digest := sha256.Sum256(rawBytes)
	_, err = s.db.ExecContext(ctx, `
		DELETE FROM tenant_dashboard_tokens
		WHERE tenant_id = $1 AND token_hash = $2
	`, tenantID, digest[:])
	if err != nil {
		return fmt.Errorf("store: revoke dashboard token: %w", err)
	}
	return nil
}

// ListDashboardTokens returns every dashboard token row
// for the given tenant, ordered by created_at descending.
// The raw token values are never returned — only label /
// created_at / last_used_at. The dashboard renders this
// on the tokens management page (BOOP-282).
func (s *Store) ListDashboardTokens(ctx context.Context, tenantID string) ([]DashboardToken, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT tenant_id, label, created_at, last_used_at
		FROM tenant_dashboard_tokens
		WHERE tenant_id = $1
		ORDER BY created_at DESC, label ASC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list dashboard tokens: %w", err)
	}
	defer rows.Close()
	var out []DashboardToken
	for rows.Next() {
		var (
			dt       DashboardToken
			created  string
			lastUsed sql.NullString
		)
		if err := rows.Scan(&dt.TenantID, &dt.Label, &created, &lastUsed); err != nil {
			return nil, fmt.Errorf("store: scan dashboard token: %w", err)
		}
		if t, err := time.Parse(time.RFC3339Nano, created); err == nil {
			dt.CreatedAt = t
		} else {
			return nil, fmt.Errorf("store: parse dashboard token created_at: %w", err)
		}
		if lastUsed.Valid && lastUsed.String != "" {
			if t, err := time.Parse(time.RFC3339Nano, lastUsed.String); err == nil {
				dt.LastUsedAt = &t
			}
		}
		out = append(out, dt)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: dashboard tokens rows: %w", err)
	}
	return out, nil
}
