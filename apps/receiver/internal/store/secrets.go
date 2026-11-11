package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// SecretKind is the slot a tenant secret lives in. The set
// is closed (the PUT endpoint validates); a new kind is a
// code change, not a free-form string.
type SecretKind string

// SecretOpenRouter is the per-tenant OpenRouter API key
// (BOOP-40). When present, submitJob injects it onto the
// runner Job; the platform key stays the fallback.
const SecretOpenRouter SecretKind = "openrouter"

// TenantSecret is one row in the tenant_secrets table.
// Enc is the KMS envelope ciphertext — the store layer
// stays crypto-free (see internal/kms); the handler owns
// the encrypt/decrypt round trip. Fingerprint is the short
// plaintext hash the UI renders instead of the value.
type TenantSecret struct {
	TenantID    string
	Kind        SecretKind
	Enc         []byte
	Fingerprint string
	RotatedAt   time.Time
	UpdatedBy   string
}

// ErrUnknownTenantSecret is the sentinel returned by
// GetTenantSecret when no row matches (tenant_id, kind).
var ErrUnknownTenantSecret = errors.New("store: unknown tenant secret")

// UpsertTenantSecret writes the secret row keyed by
// (tenant_id, kind). The caller has already encrypted and
// fingerprinted; this is a dumb row write.
func (s *Store) UpsertTenantSecret(ctx context.Context, sec TenantSecret) (TenantSecret, error) {
	if sec.TenantID == "" || sec.Kind == "" {
		return TenantSecret{}, errors.New("store: UpsertTenantSecret: empty tenant_id or kind")
	}
	if len(sec.Enc) == 0 {
		return TenantSecret{}, errors.New("store: UpsertTenantSecret: empty enc blob")
	}
	if sec.Fingerprint == "" {
		return TenantSecret{}, errors.New("store: UpsertTenantSecret: empty fingerprint")
	}
	if sec.RotatedAt.IsZero() {
		sec.RotatedAt = time.Now().UTC()
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO tenant_secrets (tenant_id, kind, enc, fingerprint, rotated_at, updated_by)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT(tenant_id, kind) DO UPDATE SET
			enc         = excluded.enc,
			fingerprint = excluded.fingerprint,
			rotated_at  = excluded.rotated_at,
			updated_by  = excluded.updated_by
	`, sec.TenantID, string(sec.Kind), sec.Enc, sec.Fingerprint,
		sec.RotatedAt.Format(time.RFC3339Nano), sec.UpdatedBy)
	if err != nil {
		return TenantSecret{}, fmt.Errorf("store: upsert tenant secret: %w", err)
	}
	return s.GetTenantSecret(ctx, sec.TenantID, sec.Kind)
}

// GetTenantSecret returns the full row (ciphertext
// included — the submitJob path decrypts) or
// ErrUnknownTenantSecret.
func (s *Store) GetTenantSecret(ctx context.Context, tenantID string, kind SecretKind) (TenantSecret, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT tenant_id, kind, enc, fingerprint, rotated_at, updated_by
		FROM tenant_secrets
		WHERE tenant_id = $1 AND kind = $2
	`, tenantID, string(kind))
	var (
		sec       TenantSecret
		kindStr   string
		rotatedAt string
	)
	if err := row.Scan(&sec.TenantID, &kindStr, &sec.Enc, &sec.Fingerprint, &rotatedAt, &sec.UpdatedBy); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return TenantSecret{}, ErrUnknownTenantSecret
		}
		return TenantSecret{}, fmt.Errorf("store: get tenant secret: %w", err)
	}
	sec.Kind = SecretKind(kindStr)
	if t, err := time.Parse(time.RFC3339Nano, rotatedAt); err == nil {
		sec.RotatedAt = t
	}
	return sec, nil
}

// ListTenantSecrets returns the tenant's secret rows with
// the ciphertext stripped (the GET endpoint renders
// fingerprints + stamps only; the bytes never leave the
// store on a read path).
func (s *Store) ListTenantSecrets(ctx context.Context, tenantID string) ([]TenantSecret, error) {
	if tenantID == "" {
		return nil, errors.New("store: ListTenantSecrets: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT tenant_id, kind, fingerprint, rotated_at, updated_by
		FROM tenant_secrets
		WHERE tenant_id = $1
		ORDER BY kind ASC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list tenant secrets: %w", err)
	}
	defer rows.Close()
	var out []TenantSecret
	for rows.Next() {
		var (
			sec       TenantSecret
			kindStr   string
			rotatedAt string
		)
		if err := rows.Scan(&sec.TenantID, &kindStr, &sec.Fingerprint, &rotatedAt, &sec.UpdatedBy); err != nil {
			return nil, fmt.Errorf("store: scan tenant secret: %w", err)
		}
		sec.Kind = SecretKind(kindStr)
		if t, err := time.Parse(time.RFC3339Nano, rotatedAt); err == nil {
			sec.RotatedAt = t
		}
		out = append(out, sec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list tenant secrets rows: %w", err)
	}
	return out, nil
}

// ListTenantSecretsWithEnc returns the tenant's secret rows WITH the
// ciphertext. Only the KMS backfill and the submit path may use it;
// the tenant-facing list path strips Enc (ListTenantSecrets).
func (s *Store) ListTenantSecretsWithEnc(ctx context.Context, tenantID string) ([]TenantSecret, error) {
	if tenantID == "" {
		return nil, errors.New("store: ListTenantSecretsWithEnc: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT tenant_id, kind, enc, fingerprint, rotated_at, updated_by
		FROM tenant_secrets
		WHERE tenant_id = $1
		ORDER BY kind ASC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list tenant secrets with enc: %w", err)
	}
	defer rows.Close()
	var out []TenantSecret
	for rows.Next() {
		var (
			sec       TenantSecret
			kindStr   string
			rotatedAt string
		)
		if err := rows.Scan(&sec.TenantID, &kindStr, &sec.Enc, &sec.Fingerprint, &rotatedAt, &sec.UpdatedBy); err != nil {
			return nil, fmt.Errorf("store: scan tenant secret with enc: %w", err)
		}
		sec.Kind = SecretKind(kindStr)
		if t, err := time.Parse(time.RFC3339Nano, rotatedAt); err == nil {
			sec.RotatedAt = t
		}
		out = append(out, sec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list tenant secrets with enc rows: %w", err)
	}
	return out, nil
}

// UpdateTenantSecretEnc replaces only the ciphertext of one tenant
// secret. The KMS backfill uses it; user-facing writes go through
// UpsertTenantSecret with a new fingerprint and rotation stamp.
func (s *Store) UpdateTenantSecretEnc(ctx context.Context, tenantID, kind string, enc []byte) error {
	if tenantID == "" || kind == "" {
		return errors.New("store: UpdateTenantSecretEnc: empty tenant_id or kind")
	}
	if len(enc) == 0 {
		return errors.New("store: UpdateTenantSecretEnc: empty enc blob")
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tenant_secrets
		SET enc = $1
		WHERE tenant_id = $2 AND kind = $3
	`, enc, tenantID, kind)
	if err != nil {
		return fmt.Errorf("store: update tenant secret enc: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return fmt.Errorf("store: update tenant secret enc rows: %w", err)
	} else if n == 0 {
		return ErrUnknownTenantSecret
	}
	return nil
}

// ListTenantSecretEncs returns the kind and ciphertext of every tenant
// secret. The KMS backfill needs only these two fields; keeping them
// separate avoids leaking a maturity type (TenantSecret) into kms.
func (s *Store) ListTenantSecretEncs(ctx context.Context, tenantID string) ([]string, [][]byte, error) {
	if tenantID == "" {
		return nil, nil, errors.New("store: ListTenantSecretEncs: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT kind, enc FROM tenant_secrets WHERE tenant_id = $1 ORDER BY kind ASC
	`, tenantID)
	if err != nil {
		return nil, nil, fmt.Errorf("store: list tenant secret encs: %w", err)
	}
	defer rows.Close()
	var kinds []string
	var encs [][]byte
	for rows.Next() {
		var kind string
		var enc []byte
		if err := rows.Scan(&kind, &enc); err != nil {
			return nil, nil, fmt.Errorf("store: scan tenant secret enc: %w", err)
		}
		kinds = append(kinds, kind)
		encs = append(encs, enc)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, fmt.Errorf("store: list tenant secret encs rows: %w", err)
	}
	return kinds, encs, nil
}
