package kms

import (
	"context"
	"fmt"
	"log/slog"
)

// EnvelopeStore is the narrow store surface the migration needs. The
// store package satisfies it structurally (store never imports kms):
// tenant ids, the three legacy ciphertext columns, and the tenant
// secret rows.
//
// The Update methods are compare-and-set: they write only when the row
// still holds the values the caller read, and report whether they did.
// Backfill runs at boot, so a receiver replica starting during a
// rollout can race a live tenant write; the CAS keeps the newer sealed
// value instead of overwriting it with the older snapshot.
type EnvelopeStore interface {
	ListTenantIDs(ctx context.Context) ([]string, error)
	TenantEncryptedBlobs(ctx context.Context, tenantID string) (client, webhook, openrouter []byte, err error)
	UpdateTenantEncryptedBlobs(ctx context.Context, tenantID string, oldClient, oldWebhook, oldOpenRouter, client, webhook, openrouter []byte) (bool, error)
	ListTenantSecretEncs(ctx context.Context, tenantID string) (kinds []string, encs [][]byte, err error)
	UpdateTenantSecretEnc(ctx context.Context, tenantID, kind string, oldEnc, enc []byte) (bool, error)
	ListProviderProfileEncs(ctx context.Context, tenantID string) (slots []string, encs [][]byte, err error)
	UpdateProviderProfileEnc(ctx context.Context, tenantID, slot string, oldEnc, enc []byte) (bool, error)
}

// BackfillCounts is what the startup log reports.
type BackfillCounts struct {
	Tenants         int
	TenantSecrets   int
	ProviderProfile int
}

// Backfill seals every legacy plaintext blob with the active provider.
// It is idempotent: a row already carrying the envelope is skipped, so
// a restarted or concurrent receiver converges instead of double
// wrapping. An identity provider (noop) is a no-op; there is nothing to
// seal, and encrypting under it would only add a prefix no key can open.
//
// The caller gates this on a sealing provider and treats an error as a
// boot failure: running a real KMS with readable plaintext rows is the
// state this migration exists to end.
func Backfill(ctx context.Context, store EnvelopeStore, p Provider, log *slog.Logger) (BackfillCounts, error) {
	var counts BackfillCounts
	if p == nil || !p.Sealing() {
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
			sealed, ok, err := sealLegacy(ctx, p, blob)
			if err != nil {
				return counts, fmt.Errorf("kms backfill: seal tenant %s column %d: %w", id, i, err)
			}
			if ok {
				next[i] = sealed
				changed = true
			}
		}
		if changed {
			updated, err := store.UpdateTenantEncryptedBlobs(ctx, id, client, webhook, openrouter, next[0], next[1], next[2])
			if err != nil {
				return counts, fmt.Errorf("kms backfill: update tenant %s: %w", id, err)
			}
			if updated {
				counts.Tenants++
			} else {
				// A newer write landed between the read and the CAS.
				// Leave it: the next boot re-reads and seals whatever
				// is still plaintext.
				log.Warn("kms backfill: tenant columns changed concurrently; left untouched", "tenant", id)
			}
		}

		kinds, encs, err := store.ListTenantSecretEncs(ctx, id)
		if err != nil {
			return counts, fmt.Errorf("kms backfill: read tenant secrets %s: %w", id, err)
		}
		for i, enc := range encs {
			sealed, ok, err := sealLegacy(ctx, p, enc)
			if err != nil {
				return counts, fmt.Errorf("kms backfill: seal tenant secret %s/%s: %w", id, kinds[i], err)
			}
			if !ok {
				continue
			}
			updated, err := store.UpdateTenantSecretEnc(ctx, id, kinds[i], enc, sealed)
			if err != nil {
				return counts, fmt.Errorf("kms backfill: update tenant secret %s/%s: %w", id, kinds[i], err)
			}
			if updated {
				counts.TenantSecrets++
			} else {
				log.Warn("kms backfill: tenant secret changed concurrently; left untouched", "tenant", id, "kind", kinds[i])
			}
		}

		slots, profEncs, err := store.ListProviderProfileEncs(ctx, id)
		if err != nil {
			return counts, fmt.Errorf("kms backfill: read provider profiles %s: %w", id, err)
		}
		for i, enc := range profEncs {
			sealed, ok, err := sealLegacy(ctx, p, enc)
			if err != nil {
				return counts, fmt.Errorf("kms backfill: seal provider profile %s/%s: %w", id, slots[i], err)
			}
			if !ok {
				continue
			}
			updated, err := store.UpdateProviderProfileEnc(ctx, id, slots[i], enc, sealed)
			if err != nil {
				return counts, fmt.Errorf("kms backfill: update provider profile %s/%s: %w", id, slots[i], err)
			}
			if updated {
				counts.ProviderProfile++
			} else {
				log.Warn("kms backfill: provider profile changed concurrently; left untouched", "tenant", id, "slot", slots[i])
			}
		}
	}
	if counts.Tenants > 0 || counts.TenantSecrets > 0 || counts.ProviderProfile > 0 {
		log.Info("kms backfill sealed legacy plaintext",
			"tenants", counts.Tenants, "tenant_secrets", counts.TenantSecrets,
			"provider_profiles", counts.ProviderProfile, "provider", p.Name())
	}
	return counts, nil
}

// sealLegacy seals a stored blob unless it is empty or already carries
// the envelope. It reports whether the blob needed sealing. Deciding
// sealed-ness from the stored bytes is correct here and only here: a
// legacy plaintext row is indistinguishable from ciphertext by shape, so
// this is a best-effort migration marker, not an invariant Seal may use.
func sealLegacy(ctx context.Context, p Provider, blob []byte) (sealed []byte, changed bool, err error) {
	if len(blob) == 0 || IsSealed(blob) {
		return blob, false, nil
	}
	sealed, err = Seal(ctx, p, blob)
	if err != nil {
		return nil, false, err
	}
	return sealed, true, nil
}

// SealedRows counts stored blobs that already carry the envelope. Booting
// the noop identity over them would make every one unreadable (Open
// rejects a sealed blob under noop), so main.go fails that boot instead
// of coming up with a tenant surface that cannot decrypt.
func SealedRows(ctx context.Context, store EnvelopeStore) (int, error) {
	ids, err := store.ListTenantIDs(ctx)
	if err != nil {
		return 0, fmt.Errorf("kms: list tenants: %w", err)
	}
	var n int
	for _, id := range ids {
		client, webhook, openrouter, err := store.TenantEncryptedBlobs(ctx, id)
		if err != nil {
			return 0, fmt.Errorf("kms: read tenant %s: %w", id, err)
		}
		for _, blob := range [][]byte{client, webhook, openrouter} {
			if IsSealed(blob) {
				n++
			}
		}
		_, encs, err := store.ListTenantSecretEncs(ctx, id)
		if err != nil {
			return 0, fmt.Errorf("kms: read tenant secrets %s: %w", id, err)
		}
		for _, enc := range encs {
			if IsSealed(enc) {
				n++
			}
		}
		// Provider profile keys share the envelope, so they share the
		// noop boot check: a sealed profile key is unreadable under noop
		// exactly like a sealed tenant secret.
		_, profileEncs, err := store.ListProviderProfileEncs(ctx, id)
		if err != nil {
			return 0, fmt.Errorf("kms: read provider profiles %s: %w", id, err)
		}
		for _, enc := range profileEncs {
			if IsSealed(enc) {
				n++
			}
		}
	}
	return n, nil
}
