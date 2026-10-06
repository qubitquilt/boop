package store

import (
	"context"
	"testing"
)

// Round-2 F1: the webhook layer asks "does this row carry a
// webhook secret" through the store's presence contract, not the
// column shape. These tests pin the contract's edges: present,
// absent, unknown tenant, and empty id.
func TestHasWebhookSecret(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)

	if _, err := s.UpsertTenant(ctx, Tenant{
		ID:               "acme",
		DisplayName:      "acme",
		Plan:             PlanSolo,
		StorageQuotaGB:   5,
		WebhookSecretEnc: []byte("blob-bytes"),
	}); err != nil {
		t.Fatalf("seed acme: %v", err)
	}
	if _, err := s.UpsertTenant(ctx, Tenant{
		ID:             "bare",
		DisplayName:    "bare",
		Plan:           PlanSolo,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed bare: %v", err)
	}

	if ok, err := s.HasWebhookSecret(ctx, "acme"); err != nil || !ok {
		t.Errorf("acme: present=%v err=%v, want true/nil", ok, err)
	}
	if ok, err := s.HasWebhookSecret(ctx, "bare"); err != nil || ok {
		t.Errorf("bare: present=%v err=%v, want false/nil", ok, err)
	}
	if _, err := s.HasWebhookSecret(ctx, "ghost"); err == nil {
		t.Error("ghost: err=nil, want ErrUnknownTenant")
	}
	if _, err := s.HasWebhookSecret(ctx, ""); err == nil {
		t.Error("empty id: err=nil, want error")
	}
}
