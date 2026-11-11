package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestProviderProfilesCRUD(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "Acme", Plan: PlanSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatal(err)
	}

	profile, err := s.UpsertProviderProfile(ctx, ProviderProfile{
		TenantID: "acme", Slot: ProviderSlotReview, Provider: "openrouter",
		Model: "minimax/minimax-m3", APIKeyEnc: []byte("sealed"),
		APIKeyFingerprint: "sha256:abc", UpdatedBy: "github:1",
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
	if err != nil || got.APIKeyFingerprint != "sha256:abc" || string(got.APIKeyEnc) != "sealed" {
		t.Fatalf("get = %+v, %v", got, err)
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
	// The list read model omits the sealed key; only GetProviderProfile
	// (the submit path) carries it.
	for _, p := range list {
		if len(p.APIKeyEnc) != 0 {
			t.Errorf("list returned ciphertext for slot %s: %q", p.Slot, p.APIKeyEnc)
		}
	}

	// Updating the same slot replaces the row.
	if _, err := s.UpsertProviderProfile(ctx, ProviderProfile{
		TenantID: "acme", Slot: ProviderSlotReview, Provider: "opencode",
		Model: "opencode/jev-1.13", UpdatedBy: "github:2",
	}); err != nil {
		t.Fatalf("update: %v", err)
	}
	got, err = s.GetProviderProfile(ctx, "acme", ProviderSlotReview)
	if err != nil || got.Provider != "opencode" || got.APIKeyFingerprint != "" {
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
