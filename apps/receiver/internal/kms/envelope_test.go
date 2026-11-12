package kms

import (
	"bytes"
	"context"
	"errors"
	"testing"
)

// BOOP-12: the Noop provider round-trips identity. The
// store layer's encrypted-blob column therefore holds
// plaintext in dev / CI; the production deployment swaps
// in a real provider at process start.
func TestNoop_EncryptDecryptRoundTrip(t *testing.T) {
	n := NewNoop()
	ctx := context.Background()

	plaintext := []byte("webhook-secret-bytes")
	cipher, err := n.Encrypt(ctx, plaintext)
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	if !bytes.Equal(cipher, plaintext) {
		t.Errorf("cipher = %q, want %q (noop must be identity)", cipher, plaintext)
	}

	got, err := n.Decrypt(ctx, cipher)
	if err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	if !bytes.Equal(got, plaintext) {
		t.Errorf("got = %q, want %q", got, plaintext)
	}
	if n.EncryptCount != 1 || n.DecryptCount != 1 {
		t.Errorf("counts = (%d, %d), want (1, 1)", n.EncryptCount, n.DecryptCount)
	}
}

// BOOP-12: empty input is rejected on both ends. A
// caller that round-trips a nil slice would write an
// empty blob to the database; catching it at the
// provider keeps the bug surface small.
func TestNoop_RejectsEmpty(t *testing.T) {
	n := NewNoop()
	ctx := context.Background()
	if _, err := n.Encrypt(ctx, nil); err == nil {
		t.Error("encrypt(nil) accepted")
	}
	if _, err := n.Encrypt(ctx, []byte{}); err == nil {
		t.Error("encrypt(empty) accepted")
	}
	if _, err := n.Decrypt(ctx, nil); err == nil {
		t.Error("decrypt(nil) accepted")
	}
	if _, err := n.Decrypt(ctx, []byte{}); err == nil {
		t.Error("decrypt(empty) accepted")
	}
}

// BOOP-12: Noop returns a defensive copy so a caller
// mutating one side cannot mutate the other. The store
// layer is the only mutation point today, but a future
// "write through cache" pass should not be able to
// silently corrupt the in-memory plaintext by re-using
// the slice header.
func TestNoop_DefensiveCopyOnEncrypt(t *testing.T) {
	n := NewNoop()
	ctx := context.Background()
	plaintext := []byte("hello")
	cipher, err := n.Encrypt(ctx, plaintext)
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	plaintext[0] = 'X'
	if cipher[0] == 'X' {
		t.Error("encrypt shared backing array with caller")
	}
}

func TestNoop_DefensiveCopyOnDecrypt(t *testing.T) {
	n := NewNoop()
	ctx := context.Background()
	cipher := []byte("hello")
	got, err := n.Decrypt(ctx, cipher)
	if err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	cipher[0] = 'X'
	if got[0] == 'X' {
		t.Error("decrypt shared backing array with caller")
	}
}

// BOOP-12: Name() is stable so log aggregation can group
// per-provider errors. A flaky name would break the
// dashboard's "errors by KMS provider" panel before it
// ever renders.
func TestNoop_NameStable(t *testing.T) {
	n := NewNoop()
	if n.Name() != "noop" {
		t.Errorf("name = %q, want noop", n.Name())
	}
	if n.Name() != "noop" {
		t.Errorf("name flipped across calls")
	}
}

// BOOP-12: NewFromEnv picks the noop provider when the
// env var is unset or "noop". main.go's startup path
// relies on this default to keep CI green.
func TestNewFromEnv_DefaultsToNoop(t *testing.T) {
	t.Setenv("BOOP_KMS_PROVIDER", "")
	p, err := NewFromEnv()
	if err != nil {
		t.Fatalf("default: %v", err)
	}
	if p.Name() != "noop" {
		t.Errorf("name = %q, want noop", p.Name())
	}

	t.Setenv("BOOP_KMS_PROVIDER", "noop")
	p, err = NewFromEnv()
	if err != nil {
		t.Fatalf("explicit noop: %v", err)
	}
	if _, ok := p.(*Noop); !ok {
		t.Errorf("provider = %T, want *Noop", p)
	}
}

// BOOP-12: an unknown provider name fails fast with a
// wrapped ErrUnknownProvider. A typo in BOOP_KMS_PROVIDER
// at the cluster level is a startup-blocking condition,
// not a "fail first webhook" condition.
func TestNewFromEnv_UnknownProvider(t *testing.T) {
	t.Setenv("BOOP_KMS_PROVIDER", "openbao-typo")
	_, err := NewFromEnv()
	if !errors.Is(err, ErrUnknownProvider) {
		t.Errorf("err = %v, want ErrUnknownProvider", err)
	}
}

// Seal passes an already-enveloped blob through unchanged so a stored
// row is never double-wrapped. Tenant input must not take that path: a
// key that merely starts with the prefix would be stored verbatim.
func TestSealTenant_RejectsEnvelopePrefix(t *testing.T) {
	ctx := context.Background()
	p := &Noop{}
	if _, err := SealTenant(ctx, p, []byte(EnvelopePrefix+"sk-or-tenant")); !errors.Is(err, ErrTenantEnvelopeInput) {
		t.Fatalf("err = %v, want ErrTenantEnvelopeInput", err)
	}
	if p.EncryptCount != 0 {
		t.Errorf("encrypt count = %d, want 0", p.EncryptCount)
	}

	enc, err := SealTenant(ctx, p, []byte("sk-or-tenant"))
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	// Under noop, Seal returns the plaintext without calling Encrypt,
	// so the counter stays where the rejected input left it.
	if !bytes.Equal(enc, []byte("sk-or-tenant")) || p.EncryptCount != 0 {
		t.Errorf("enc = %q, count = %d", enc, p.EncryptCount)
	}
}
