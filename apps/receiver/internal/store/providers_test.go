package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/kms"
)

func TestProviderProfilesCRUD(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "Acme", Plan: PlanSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatal(err)
	}

	// Seal through the same helper the handler uses, so the row carries
	// real envelope bytes rather than a stand-in literal.
	sealedKey, err := kms.SealTenant(ctx, kms.NewNoop(), []byte("sk-or-tenant"))
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	fingerprint := "sha256:abc"

	profile, err := s.UpsertProviderProfile(ctx, ProviderProfile{
		TenantID: "acme", Slot: ProviderSlotReview, Provider: "openrouter",
		Model: "minimax/minimax-m3", APIKeyEnc: sealedKey,
		APIKeyFingerprint: fingerprint, UpdatedBy: "github:1",
	})
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if profile.Slot != ProviderSlotReview || profile.Provider != "openrouter" || profile.Model != "minimax/minimax-m3" {
		t.Fatalf("profile = %+v", profile)
	}
	if profile.UpdatedAt.IsZero() {
		t.Error("updated_at not stamped")
	}

	got, err := s.GetProviderProfile(ctx, "acme", ProviderSlotReview)
	if err != nil || got.APIKeyFingerprint != fingerprint || string(got.APIKeyEnc) != string(sealedKey) {
		t.Fatalf("get = %+v, %v", got, err)
	}
	if plain, err := kms.Open(ctx, kms.NewNoop(), got.APIKeyEnc); err != nil || string(plain) != "sk-or-tenant" {
		t.Errorf("stored key opens to %q, %v", plain, err)
	}

	if _, err := s.UpsertProviderProfile(ctx, ProviderProfile{
		TenantID: "acme", Slot: ProviderSlotClassification, Provider: "custom",
		Model: "jev-latest", BaseURL: "https://llm.example/v1", Protocol: "openai-compatible",
		UpdatedBy: "github:1", UpdatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("classification upsert: %v", err)
	}
	list, err := s.ListProviderProfiles(ctx, "acme")
	if err != nil || len(list) != 2 {
		t.Fatalf("list = %+v, %v", list, err)
	}
	// Ordered by slot: classification before review.
	if list[0].Slot != ProviderSlotClassification || list[1].Slot != ProviderSlotReview {
		t.Errorf("order = %s, %s", list[0].Slot, list[1].Slot)
	}
	// The list read model is ProviderProfileSummary, which has no
	// ciphertext field; the fingerprint still rides it.
	if list[1].APIKeyFingerprint != fingerprint {
		t.Errorf("review fingerprint = %q, want %q", list[1].APIKeyFingerprint, fingerprint)
	}
	if list[0].APIKeyFingerprint != "" {
		t.Errorf("classification fingerprint = %q, want empty", list[0].APIKeyFingerprint)
	}

	// Updating the same slot replaces the row.
	if _, err := s.UpsertProviderProfile(ctx, ProviderProfile{
		TenantID: "acme", Slot: ProviderSlotReview, Provider: "opencode",
		Model: "opencode/jev-1.13", UpdatedBy: "github:2",
	}); err != nil {
		t.Fatalf("update: %v", err)
	}
	got, err = s.GetProviderProfile(ctx, "acme", ProviderSlotReview)
	if err != nil || got.Provider != "opencode" || got.APIKeyFingerprint != "" || len(got.APIKeyEnc) != 0 {
		t.Fatalf("updated = %+v, %v", got, err)
	}

	found, err := s.DeleteProviderProfile(ctx, "acme", ProviderSlotReview)
	if err != nil || !found {
		t.Fatalf("delete = %v, %v", found, err)
	}
	if _, err := s.GetProviderProfile(ctx, "acme", ProviderSlotReview); !errors.Is(err, ErrUnknownProviderProfile) {
		t.Fatalf("get after delete = %v", err)
	}
	found, err = s.DeleteProviderProfile(ctx, "acme", ProviderSlotReview)
	if err != nil || found {
		t.Fatalf("second delete = %v, %v", found, err)
	}
}

// Every provider-profile method rejects an empty tenant id, so a caller
// cannot read "empty argument" as "no such profile".
func TestProviderProfilesRejectEmptyTenant(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.GetProviderProfile(ctx, "", ProviderSlotReview); err == nil || errors.Is(err, ErrUnknownProviderProfile) {
		t.Errorf("get error = %v, want a bad-input error", err)
	}
	if _, err := s.ListProviderProfiles(ctx, ""); err == nil {
		t.Error("list accepted an empty tenant")
	}
	if _, err := s.DeleteProviderProfile(ctx, "", ProviderSlotReview); err == nil {
		t.Error("delete accepted an empty tenant")
	}
	if _, _, err := s.ListProviderProfileEncs(ctx, ""); err == nil {
		t.Error("list encs accepted an empty tenant")
	}
}

// The KMS migration accessors are the only readers that see the sealed
// key, and their compare-and-set refuses a stale snapshot.
func TestProviderProfileEncsCompareAndSet(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "Acme", Plan: PlanSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatal(err)
	}
	oldKey, err := kms.SealTenant(ctx, kms.NewNoop(), []byte("old"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpsertProviderProfile(ctx, ProviderProfile{
		TenantID: "acme", Slot: ProviderSlotReview, Provider: "openrouter",
		Model: "m", APIKeyEnc: oldKey, UpdatedBy: "github:1",
	}); err != nil {
		t.Fatal(err)
	}

	slots, encs, err := s.ListProviderProfileEncs(ctx, "acme")
	if err != nil || len(slots) != 1 || slots[0] != "review" || string(encs[0]) != string(oldKey) {
		t.Fatalf("list encs = %v, %q, %v", slots, encs, err)
	}

	newKey, err := kms.SealTenant(ctx, kms.NewNoop(), []byte("new"))
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := s.UpdateProviderProfileEnc(ctx, "acme", "review", oldKey, newKey); err != nil || !ok {
		t.Fatalf("update = %v, %v", ok, err)
	}
	// The same snapshot no longer matches: a concurrent PUT won.
	if ok, err := s.UpdateProviderProfileEnc(ctx, "acme", "review", oldKey, newKey); err != nil || ok {
		t.Fatalf("stale update = %v, %v", ok, err)
	}
	got, err := s.GetProviderProfile(ctx, "acme", ProviderSlotReview)
	if err != nil || string(got.APIKeyEnc) != string(newKey) {
		t.Fatalf("key = %q, %v; want the first update", got.APIKeyEnc, err)
	}
}
