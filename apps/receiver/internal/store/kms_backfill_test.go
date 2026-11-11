package store

import (
	"bytes"
	"context"
	"testing"
)

// The KMS backfill writes through compare-and-set accessors so a
// receiver replica starting during a rollout cannot overwrite a newer
// tenant write with its older snapshot. These tests pin the two
// properties the backfill relies on: a matching update writes, a stale
// one reports false and leaves the row alone.

func TestUpdateTenantEncryptedBlobs_CAS(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{
		ID:                       "acme",
		DisplayName:              "Acme",
		Plan:                     PlanSolo,
		GitHubAppClientSecretEnc: []byte("client-plain"),
		WebhookSecretEnc:         []byte("webhook-plain"),
	}); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}
	oldClient, oldWebhook, oldOpenRouter, err := s.TenantEncryptedBlobs(ctx, "acme")
	if err != nil {
		t.Fatalf("read blobs: %v", err)
	}
	if string(oldClient) != "client-plain" || string(oldWebhook) != "webhook-plain" || oldOpenRouter != nil {
		t.Fatalf("blobs = %q, %q, %v", oldClient, oldWebhook, oldOpenRouter)
	}
	before, err := s.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}

	updated, err := s.UpdateTenantEncryptedBlobs(ctx, "acme",
		oldClient, oldWebhook, oldOpenRouter,
		[]byte("client-sealed"), []byte("webhook-sealed"), []byte("openrouter-sealed"))
	if err != nil || !updated {
		t.Fatalf("matching update = %v, %v; want true", updated, err)
	}
	client, webhook, openrouter, err := s.TenantEncryptedBlobs(ctx, "acme")
	if err != nil {
		t.Fatalf("read after update: %v", err)
	}
	if !bytes.Equal(client, []byte("client-sealed")) || !bytes.Equal(webhook, []byte("webhook-sealed")) || !bytes.Equal(openrouter, []byte("openrouter-sealed")) {
		t.Fatalf("after update = %q, %q, %q", client, webhook, openrouter)
	}
	after, err := s.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant after: %v", err)
	}
	if !after.UpdatedAt.Equal(before.UpdatedAt) {
		t.Errorf("updated_at moved from %v to %v; a KMS migration is not a tenant edit", before.UpdatedAt, after.UpdatedAt)
	}

	// The snapshot is stale now: the same call must not write.
	updated, err = s.UpdateTenantEncryptedBlobs(ctx, "acme",
		oldClient, oldWebhook, oldOpenRouter,
		[]byte("stale-client"), []byte("stale-webhook"), nil)
	if err != nil {
		t.Fatalf("stale update: %v", err)
	}
	if updated {
		t.Fatal("stale update reported a write")
	}
	client, _, _, err = s.TenantEncryptedBlobs(ctx, "acme")
	if err != nil {
		t.Fatalf("read after stale: %v", err)
	}
	if !bytes.Equal(client, []byte("client-sealed")) {
		t.Errorf("stale update overwrote client secret: %q", client)
	}
}

func TestUpdateTenantSecretEnc_CAS(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "Acme", Plan: PlanSolo}); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}
	if _, err := s.UpsertTenantSecret(ctx, TenantSecret{
		TenantID:    "acme",
		Kind:        SecretOpenRouter,
		Enc:         []byte("older"),
		Fingerprint: "fp",
	}); err != nil {
		t.Fatalf("upsert secret: %v", err)
	}

	updated, err := s.UpdateTenantSecretEnc(ctx, "acme", string(SecretOpenRouter), []byte("older"), []byte("sealed"))
	if err != nil || !updated {
		t.Fatalf("matching update = %v, %v; want true", updated, err)
	}
	sec, err := s.GetTenantSecret(ctx, "acme", SecretOpenRouter)
	if err != nil {
		t.Fatalf("get secret: %v", err)
	}
	if !bytes.Equal(sec.Enc, []byte("sealed")) {
		t.Errorf("enc = %q, want sealed", sec.Enc)
	}

	updated, err = s.UpdateTenantSecretEnc(ctx, "acme", string(SecretOpenRouter), []byte("older"), []byte("stale"))
	if err != nil {
		t.Fatalf("stale update: %v", err)
	}
	if updated {
		t.Fatal("stale update reported a write")
	}
	sec, err = s.GetTenantSecret(ctx, "acme", SecretOpenRouter)
	if err != nil {
		t.Fatalf("get secret after stale: %v", err)
	}
	if !bytes.Equal(sec.Enc, []byte("sealed")) {
		t.Errorf("stale update overwrote enc: %q", sec.Enc)
	}
	if sec.Fingerprint != "fp" {
		t.Errorf("fingerprint = %q, want fp (the backfill must not rewrite it)", sec.Fingerprint)
	}
}
