package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// ProviderSlot is where a tenant provider profile applies. `review`
// runs the model calls; `classification` answers the decision
// questions. A missing classification row means Decisions are off.
type ProviderSlot string

const (
	ProviderSlotReview         ProviderSlot = "review"
	ProviderSlotClassification ProviderSlot = "classification"
)

// ProviderProfile is one tenant-owned provider selection. APIKeyEnc is
// KMS-sealed (see internal/kms); the plaintext never reaches the store.
type ProviderProfile struct {
	TenantID          string
	Slot              ProviderSlot
	Provider          string
	Model             string
	BaseURL           string
	Protocol          string
	APIKeyEnc         []byte
	APIKeyFingerprint string
	UpdatedAt         time.Time
	UpdatedBy         string
}

// ProviderProfileSummary is the list read model: the row without the
// sealed key. The omission is in the type, so a list caller cannot
// mistake the zero bytes for data.
type ProviderProfileSummary struct {
	TenantID          string
	Slot              ProviderSlot
	Provider          string
	Model             string
	BaseURL           string
	Protocol          string
	APIKeyFingerprint string
	UpdatedAt         time.Time
	UpdatedBy         string
}

// Summary drops the sealed key, the only field the list reads cannot
// return.
func (p ProviderProfile) Summary() ProviderProfileSummary {
	return ProviderProfileSummary{
		TenantID:          p.TenantID,
		Slot:              p.Slot,
		Provider:          p.Provider,
		Model:             p.Model,
		BaseURL:           p.BaseURL,
		Protocol:          p.Protocol,
		APIKeyFingerprint: p.APIKeyFingerprint,
		UpdatedAt:         p.UpdatedAt,
		UpdatedBy:         p.UpdatedBy,
	}
}

// ErrUnknownProviderProfile is returned when a tenant has no profile
// for the requested slot.
var ErrUnknownProviderProfile = errors.New("store: unknown tenant provider profile")

// UpsertProviderProfile writes the row keyed by (tenant_id, slot). The
// caller has already sealed the key and computed the fingerprint.
func (s *Store) UpsertProviderProfile(ctx context.Context, p ProviderProfile) (ProviderProfile, error) {
	if p.TenantID == "" || p.Slot == "" {
		return ProviderProfile{}, errors.New("store: UpsertProviderProfile: empty tenant_id or slot")
	}
	if p.Provider == "" || p.Model == "" {
		return ProviderProfile{}, errors.New("store: UpsertProviderProfile: empty provider or model")
	}
	if p.UpdatedAt.IsZero() {
		p.UpdatedAt = time.Now().UTC()
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO tenant_provider_profiles
			(tenant_id, slot, provider, model, base_url, protocol,
			 api_key_enc, api_key_fingerprint, updated_at, updated_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
		ON CONFLICT (tenant_id, slot) DO UPDATE SET
			provider            = excluded.provider,
			model               = excluded.model,
			base_url            = excluded.base_url,
			protocol            = excluded.protocol,
			api_key_enc         = excluded.api_key_enc,
			api_key_fingerprint = excluded.api_key_fingerprint,
			updated_at          = excluded.updated_at,
			updated_by          = excluded.updated_by
	`, p.TenantID, string(p.Slot), p.Provider, p.Model, p.BaseURL, p.Protocol,
		nullBytes(p.APIKeyEnc), p.APIKeyFingerprint,
		p.UpdatedAt.Format(time.RFC3339Nano), p.UpdatedBy)
	if err != nil {
		return ProviderProfile{}, fmt.Errorf("store: upsert provider profile: %w", err)
	}
	return s.GetProviderProfile(ctx, p.TenantID, p.Slot)
}

// GetProviderProfile returns one profile or ErrUnknownProviderProfile.
func (s *Store) GetProviderProfile(ctx context.Context, tenantID string, slot ProviderSlot) (ProviderProfile, error) {
	if tenantID == "" || slot == "" {
		return ProviderProfile{}, errors.New("store: GetProviderProfile: empty tenant_id or slot")
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT tenant_id, slot, provider, model, base_url, protocol,
		       api_key_enc, api_key_fingerprint, updated_at, updated_by
		FROM tenant_provider_profiles
		WHERE tenant_id = $1 AND slot = $2
	`, tenantID, string(slot))
	var (
		p         ProviderProfile
		slotStr   string
		updatedAt string
	)
	if err := row.Scan(&p.TenantID, &slotStr, &p.Provider, &p.Model, &p.BaseURL, &p.Protocol,
		&p.APIKeyEnc, &p.APIKeyFingerprint, &updatedAt, &p.UpdatedBy); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ProviderProfile{}, ErrUnknownProviderProfile
		}
		return ProviderProfile{}, fmt.Errorf("store: get provider profile: %w", err)
	}
	p.Slot = ProviderSlot(slotStr)
	if t, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
		p.UpdatedAt = t
	}
	return p, nil
}

// ListProviderProfiles returns every profile for a tenant, ordered by
// slot. The sealed key is not part of the read model: list callers get
// fingerprints and stamps, and the submit path (when it lands) reads the
// one profile it needs with GetProviderProfile.
func (s *Store) ListProviderProfiles(ctx context.Context, tenantID string) ([]ProviderProfileSummary, error) {
	if tenantID == "" {
		return nil, errors.New("store: ListProviderProfiles: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT tenant_id, slot, provider, model, base_url, protocol,
		       api_key_fingerprint, updated_at, updated_by
		FROM tenant_provider_profiles
		WHERE tenant_id = $1
		ORDER BY slot ASC
	`, tenantID)
	if err != nil {
		return nil, fmt.Errorf("store: list provider profiles: %w", err)
	}
	defer rows.Close()
	var out []ProviderProfileSummary
	for rows.Next() {
		var (
			p         ProviderProfileSummary
			slotStr   string
			updatedAt string
		)
		if err := rows.Scan(&p.TenantID, &slotStr, &p.Provider, &p.Model, &p.BaseURL, &p.Protocol,
			&p.APIKeyFingerprint, &updatedAt, &p.UpdatedBy); err != nil {
			return nil, fmt.Errorf("store: scan provider profile: %w", err)
		}
		p.Slot = ProviderSlot(slotStr)
		if t, err := time.Parse(time.RFC3339Nano, updatedAt); err == nil {
			p.UpdatedAt = t
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: list provider profiles rows: %w", err)
	}
	return out, nil
}

// DeleteProviderProfile removes one slot. The bool reports whether a
// row existed, so the HTTP layer can return 404 without a second read.
func (s *Store) DeleteProviderProfile(ctx context.Context, tenantID string, slot ProviderSlot) (bool, error) {
	if tenantID == "" || slot == "" {
		return false, errors.New("store: DeleteProviderProfile: empty tenant_id or slot")
	}
	res, err := s.db.ExecContext(ctx, `
		DELETE FROM tenant_provider_profiles WHERE tenant_id = $1 AND slot = $2
	`, tenantID, string(slot))
	if err != nil {
		return false, fmt.Errorf("store: delete provider profile: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: delete provider profile rows: %w", err)
	}
	return n > 0, nil
}

// ListProviderProfileEncs returns the slot and ciphertext of every
// provider profile for a tenant. The KMS backfill needs only these two
// fields; keeping them separate avoids leaking the profile type into kms.
// Migration accessor; see ListTenantIDs for the removal note.
func (s *Store) ListProviderProfileEncs(ctx context.Context, tenantID string) ([]string, [][]byte, error) {
	if tenantID == "" {
		return nil, nil, errors.New("store: ListProviderProfileEncs: empty tenant_id")
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT slot, api_key_enc FROM tenant_provider_profiles
		WHERE tenant_id = $1 ORDER BY slot ASC
	`, tenantID)
	if err != nil {
		return nil, nil, fmt.Errorf("store: list provider profile encs: %w", err)
	}
	defer rows.Close()
	var slots []string
	var encs [][]byte
	for rows.Next() {
		var slot string
		var enc []byte
		if err := rows.Scan(&slot, &enc); err != nil {
			return nil, nil, fmt.Errorf("store: scan provider profile enc: %w", err)
		}
		slots = append(slots, slot)
		encs = append(encs, enc)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, fmt.Errorf("store: list provider profile encs rows: %w", err)
	}
	return slots, encs, nil
}

// UpdateProviderProfileEnc replaces the sealed key of one profile only
// when it still holds the bytes the caller read, and reports whether it
// wrote. A false return means a concurrent PUT landed first, so the
// backfill's snapshot is stale and must not overwrite the newer key.
// Migration accessor; see ListTenantIDs for the removal note.
func (s *Store) UpdateProviderProfileEnc(ctx context.Context, tenantID, slot string, oldEnc, enc []byte) (bool, error) {
	if tenantID == "" || slot == "" {
		return false, errors.New("store: UpdateProviderProfileEnc: empty tenant_id or slot")
	}
	if len(enc) == 0 {
		return false, errors.New("store: UpdateProviderProfileEnc: empty enc blob")
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE tenant_provider_profiles
		SET api_key_enc = $1
		WHERE tenant_id = $2 AND slot = $3 AND api_key_enc IS NOT DISTINCT FROM $4
	`, enc, tenantID, slot, nullBytes(oldEnc))
	if err != nil {
		return false, fmt.Errorf("store: update provider profile enc: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("store: update provider profile enc rows: %w", err)
	}
	return n > 0, nil
}
