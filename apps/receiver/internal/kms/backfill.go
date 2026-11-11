package kms

import (
	"context"
	"fmt"
	"log/slog"
)

// BackfillStore is the narrow store surface the migration needs. The
// store package satisfies it structurally (store never imports kms):
// tenant ids, the three legacy ciphertext columns, and the tenant
// secret rows.
type BackfillStore interface {
	ListTenantIDs(ctx context.Context) ([]string, error)
	TenantEncryptedBlobs(ctx context.Context, tenantID string) (client, webhook, openrouter []byte, err error)
	UpdateTenantEncryptedBlobs(ctx context.Context, tenantID string, client, webhook, openrouter []byte) error
	ListTenantSecretEncs(ctx context.Context, tenantID string) (kinds []string, encs [][]byte, err error)
	UpdateTenantSecretEnc(ctx context.Context, tenantID, kind string, enc []byte) error
}

// BackfillCounts is what the startup log reports.
type BackfillCounts struct {
	Tenants       int
	TenantSecrets int
}

// Backfill seals every legacy plaintext blob with the active provider.
// It is idempotent: a row already carrying the envelope is skipped, so
// a restarted or concurrent receiver converges instead of double
// wrapping. A noop provider is a no-op (there is nothing to seal).
//
// The caller gates this on a non-noop provider and treats an error as a
// boot failure: running a real KMS with readable plaintext rows is the
// state this migration exists to end.
func Backfill(ctx context.Context, store BackfillStore, p Provider, log *slog.Logger) (BackfillCounts, error) {
	var counts BackfillCounts
	if p == nil || p.Name() == "noop" {
		return counts, nil
	}
	ids, err := store.ListTenantIDs(ctx)
	if err != nil {
		return counts, fmt.Errorf("kms backfill: list tenants: %w", err)
	}
	for _, id := range ids {
		client, webhook, openrouter, err := store.TenantEncryptedBlobs(ctx, id)
		if err != nil {
			return counts, fmt.Errorf("kms backfill: read tenant %s: %w", id, err)
		}
		next := [][]byte{client, webhook, openrouter}
		changed := false
		for i, blob := range next {
			if len(blob) == 0 || IsSealed(blob) {
				continue
			}
			sealed, err := Seal(ctx, p, blob)
			if err != nil {
				return counts, fmt.Errorf("kms backfill: seal tenant %s column %d: %w", id, i, err)
			}
			next[i] = sealed
			changed = true
		}
		if changed {
			if err := store.UpdateTenantEncryptedBlobs(ctx, id, next[0], next[1], next[2]); err != nil {
				return counts, fmt.Errorf("kms backfill: update tenant %s: %w", id, err)
			}
			counts.Tenants++
		}

		kinds, encs, err := store.ListTenantSecretEncs(ctx, id)
		if err != nil {
			return counts, fmt.Errorf("kms backfill: read tenant secrets %s: %w", id, err)
		}
		for i, enc := range encs {
			if len(enc) == 0 || IsSealed(enc) {
				continue
			}
			sealed, err := Seal(ctx, p, enc)
			if err != nil {
				return counts, fmt.Errorf("kms backfill: seal tenant secret %s/%s: %w", id, kinds[i], err)
			}
			if err := store.UpdateTenantSecretEnc(ctx, id, kinds[i], sealed); err != nil {
				return counts, fmt.Errorf("kms backfill: update tenant secret %s/%s: %w", id, kinds[i], err)
			}
			counts.TenantSecrets++
		}
	}
	if counts.Tenants > 0 || counts.TenantSecrets > 0 {
		log.Info("kms backfill sealed legacy plaintext", "tenants", counts.Tenants, "tenant_secrets", counts.TenantSecrets, "provider", p.Name())
	}
	return counts, nil
}
