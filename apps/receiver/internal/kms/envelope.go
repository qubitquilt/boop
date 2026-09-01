// Package kms is the receiver's pluggable envelope-encryption
// boundary. It owns the contract between the store layer
// (which sees ciphertext only) and a backing crypto provider
// (which holds the cluster's KEK and DEK).
//
// The interface is intentionally small: Encrypt and Decrypt
// are the only two operations the store layer ever needs,
// and the backing provider can be anything from a noop
// (local dev / CI) to OpenBao Transit (the homelab target,
// wired in a later ticket) without the store package
// knowing.
//
// The split keeps the store layer crypto-free: the helpers
// in apps/receiver/internal/store/tenants.go read and write
// the encrypted-blob columns as opaque []byte, and the
// caller (the webhook handler) owns the KMS round trip.
// A future migration to per-tenant KMS keys (BOOP-302) only
// has to swap the provider, not the store API.
package kms

import (
	"context"
	"errors"
	"fmt"
	"os"
)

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
// any other value returns ErrUnknownProvider wrapped with
// the offending name so the operator can spot the typo.
//
// A future commit adds "openbao-transit" once the cluster
// side is wired. Today, noop is the only supported value
// and the receiver's exit-on-startup path is the gate.
func NewFromEnv() (Provider, error) {
	name := os.Getenv("BOOP_KMS_PROVIDER")
	if name == "" || name == "noop" {
		return NewNoop(), nil
	}
	return nil, fmt.Errorf("%w: %q", ErrUnknownProvider, name)
}
