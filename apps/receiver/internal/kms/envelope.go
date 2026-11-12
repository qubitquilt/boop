// Package kms is the receiver's pluggable envelope-encryption
// boundary. It owns the contract between the store layer
// (which sees ciphertext only) and a backing crypto provider
// (which holds the cluster's KEK and DEK).
//
// The interface is intentionally small: Encrypt and Decrypt
// are the only two crypto operations the store layer ever
// needs, plus Sealing as the capability that says whether
// they encrypt at all. The backing provider can be anything
// from a noop (local dev / CI) to OpenBao Transit (the
// homelab target, wired in a later ticket) without the
// store package knowing.
//
// The split keeps the store layer crypto-free: the helpers
// in apps/receiver/internal/store/tenants.go read and write
// the encrypted-blob columns as opaque []byte, and the
// caller (the webhook handler) owns the KMS round trip.
// A future migration to per-tenant KMS keys (BOOP-52) only
// has to swap the provider, not the store API.
package kms

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
)

// EnvelopePrefix marks a ciphertext produced by Seal. A blob without
// it is legacy plaintext from the noop era and is returned unchanged
// by Open; Backfill rewrites those rows once a real provider is active.
const EnvelopePrefix = "boop:v2:"

// IsSealed reports whether a stored blob already carries the envelope.
// It is a storage check for the migration only: Seal never consults it,
// so a plaintext that happens to begin with the prefix is still
// encrypted. The shape alone cannot tell legacy plaintext from
// ciphertext, so Backfill treats a prefixed row as already sealed.
func IsSealed(blob []byte) bool {
	return len(blob) >= len(EnvelopePrefix) && string(blob[:len(EnvelopePrefix)]) == EnvelopePrefix
}

// Seal encrypts plaintext through the provider and returns the stored
// envelope. It refuses empty input. Every call encrypts, including a
// plaintext that happens to start with EnvelopePrefix: deciding
// sealed-ness from the value's shape is what let a user-supplied secret
// be stored in cleartext, so only Backfill may skip a prefixed row.
func Seal(ctx context.Context, p Provider, plaintext []byte) ([]byte, error) {
	if len(plaintext) == 0 {
		return nil, errors.New("kms: empty plaintext")
	}
	// The noop provider is the dev/CI identity. Keeping it unprefixed
	// preserves the dev fixture contract; the startup backfill seals
	// those rows when a real provider is configured.
	if !p.Sealing() {
		return append([]byte(nil), plaintext...), nil
	}
	ct, err := p.Encrypt(ctx, plaintext)
	if err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(EnvelopePrefix)+len(ct))
	out = append(out, EnvelopePrefix...)
	out = append(out, ct...)
	return out, nil
}

// ErrTenantEnvelopeInput is returned by SealTenant when tenant-supplied
// plaintext already carries the envelope prefix.
var ErrTenantEnvelopeInput = errors.New("kms: tenant plaintext carries the envelope prefix")

// SealTenant seals tenant-supplied plaintext. Seal's IsSealed
// short-circuit exists for stored blobs (never double-wrap a row), and
// it would store a tenant value that merely starts with the prefix
// verbatim. Tenant input therefore never takes that path: a value that
// looks sealed is an error, not a blob to pass through.
func SealTenant(ctx context.Context, p Provider, plaintext []byte) ([]byte, error) {
	if IsSealed(plaintext) {
		return nil, ErrTenantEnvelopeInput
	}
	return Seal(ctx, p, plaintext)
}

// Open reverses Seal. Under noop, a legacy blob is returned as-is so
// dev/CI fixtures keep working. Under a real provider an unprefixed
// blob is an error, not a silent plaintext read: the startup backfill
// must have sealed it, and a row that appears afterwards is a bug.
func Open(ctx context.Context, p Provider, blob []byte) ([]byte, error) {
	if len(blob) == 0 {
		return nil, errors.New("kms: empty ciphertext")
	}
	if !IsSealed(blob) {
		if !p.Sealing() {
			return blob, nil
		}
		return nil, errors.New("kms: unsealed blob with provider " + p.Name())
	}
	if !p.Sealing() {
		return nil, errors.New("kms: sealed blob cannot be opened by noop")
	}
	return p.Decrypt(ctx, blob[len(EnvelopePrefix):])
}

// Provider is the contract a KMS backend implements. Encrypt
// and Decrypt are inverses: Decrypt(Encrypt(p)) == p for any
// non-empty plaintext. The implementations are responsible
// for authentication tags, version stamping, and any
// provider-specific framing — callers see raw bytes in and
// raw bytes out.
//
// Errors are wrapped with the provider name so a dashboard
// log line can distinguish "the noop provider rejected
// empty input" from "OpenBao is unreachable". The store
// layer surfaces the error as-is; the handler maps it to
// the appropriate HTTP status (503 for provider
// unreachable, 500 for any other failure).
type Provider interface {
	// Encrypt returns the ciphertext for plaintext. An
	// empty plaintext is rejected (the store layer never
	// writes an empty blob; a caller that does so has
	// probably confused nil with "no value yet").
	Encrypt(ctx context.Context, plaintext []byte) ([]byte, error)

	// Decrypt returns the plaintext for ciphertext. An
	// empty ciphertext is rejected (a missing blob lands
	// as nil before it ever reaches the provider).
	Decrypt(ctx context.Context, ciphertext []byte) ([]byte, error)

	// Name is a short identifier used in logs and
	// structured fields ("noop", "openbao-transit").
	// Stable across calls so log aggregation can group
	// per-provider errors.
	Name() string

	// Sealing reports whether Encrypt actually produces
	// ciphertext. The noop identity returns false; every real
	// provider returns true. Seal, Open, Backfill, and boot
	// gates all key policy on this capability, never on Name,
	// so a wrapper or test double cannot change crypto behavior
	// by reporting a different label.
	Sealing() bool
}

// Noop is the dev / CI provider. Encrypt is the identity
// function (the bytes are stored as-is); Decrypt is the
// same identity function. The store column then contains
// plaintext, which is fine for tests and local dev but
// not for any environment that talks to a real GitHub
// App — the secret would land on disk in the clear.
//
// Noop is intentionally cheap so the test suite does not
// pay a crypto round trip per row. A unit-test-only
// counter (encryptCount, decryptCount) lets the handler
// tests assert the round trip without a real provider.
type Noop struct {
	// EncryptCount and DecryptCount are exposed for
	// tests. Production code does not read them.
	EncryptCount int
	DecryptCount int
}

// NewNoop returns a fresh Noop provider. The receiver
// process holds the provider as a long-lived global, so
// the counters reflect "calls since startup" — the handler
// tests reset them via the returned *Noop.
func NewNoop() *Noop {
	return &Noop{}
}

// Name returns "noop". Stable across calls.
func (n *Noop) Name() string { return "noop" }

// Sealing reports false: Encrypt is the identity function, so blobs
// written under noop stay readable plaintext.
func (n *Noop) Sealing() bool { return false }

// Encrypt returns plaintext unchanged and bumps the
// counter. Empty plaintext is rejected so a confused
// caller cannot accidentally write an empty blob.
func (n *Noop) Encrypt(ctx context.Context, plaintext []byte) ([]byte, error) {
	if len(plaintext) == 0 {
		return nil, errors.New("kms noop: empty plaintext")
	}
	n.EncryptCount++
	out := make([]byte, len(plaintext))
	copy(out, plaintext)
	return out, nil
}

// Decrypt returns ciphertext unchanged and bumps the
// counter. Empty ciphertext is rejected so a missing
// blob surfaces as a clean error rather than an
// empty-string webhooks secret.
func (n *Noop) Decrypt(ctx context.Context, ciphertext []byte) ([]byte, error) {
	if len(ciphertext) == 0 {
		return nil, errors.New("kms noop: empty ciphertext")
	}
	n.DecryptCount++
	out := make([]byte, len(ciphertext))
	copy(out, ciphertext)
	return out, nil
}

// ErrUnknownProvider is the sentinel returned by New from
// the BOOP_KMS_PROVIDER env var when the value is not one
// of the supported provider names. main.go maps this to a
// startup failure so a typo in the env is caught at boot
// rather than at first webhook.
var ErrUnknownProvider = errors.New("kms: unknown provider")

// NewFromEnv selects a Provider based on the
// BOOP_KMS_PROVIDER env var. "noop" returns a fresh Noop;
// "openbao-transit" reads BOOP_KMS_TRANSIT_{ADDR,KEY,TOKEN,...};
// any other value returns ErrUnknownProvider wrapped with the
// offending name so the operator can spot the typo.
func NewFromEnv() (Provider, error) {
	name := strings.TrimSpace(os.Getenv("BOOP_KMS_PROVIDER"))
	switch name {
	case "", "noop":
		return NewNoop(), nil
	case "openbao-transit":
		return newTransitFromEnv()
	default:
		return nil, fmt.Errorf("%w: %q", ErrUnknownProvider, name)
	}
}
