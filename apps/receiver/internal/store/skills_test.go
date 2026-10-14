package store

// BOOP-292j tests (translated): dispatch counts per tier
// (solo→3, power_solo→5, team→8, enterprise→12), disable-one-
// removes-it, and the ceiling over the tenant allow-list.

import (
	"context"
	"testing"
)

// seedSkillCatalog plants `n` enabled solo-tier skills. Each
// test adds its own tier-gated / disabled extras.
func seedSkillCatalog(t *testing.T, s *Store, ctx context.Context, n int) {
	t.Helper()
	fixtures := make([]SkillSeedEntry, 0, n)
	for i := 0; i < n; i++ {
		name := "skill-" + string(rune('a'+i))
		fixtures = append(fixtures, SkillSeedEntry{
			Name: name, DisplayName: name, Description: "d",
			Bucket: "pattern", Effort: 1, File: name + ".md",
			PromptTemplate: struct {
				Name         string   `json:"name"`
				Role         string   `json:"role"`
				SystemPrompt string   `json:"system_prompt"`
				OutputSchema any      `json:"output_schema"`
				Examples     []string `json:"examples"`
			}{Name: name, Role: "r", SystemPrompt: "sp"},
			TierMin: "solo", MaxConcurrency: 4,
		})
	}
	if err := s.SeedSkills(ctx, fixtures); err != nil {
		t.Fatalf("seed skills: %v", err)
	}
}

// The quota ladder surfaces the per-tier dispatch ceiling:
// solo→3, power_solo→5, team→8, enterprise→12. The receiver
// returns the full 30-skill eligible menu; the runner's
// selectSkills applies the ceiling (pinned in the runner suite).
func TestResolveSkills_TierLadderCounts(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSkillCatalog(t, s, ctx, 30)

	cases := []struct {
		tier  TenantPlan
		count int
	}{
		{PlanSolo, 3},
		{PlanPowerSolo, 5},
		{PlanTeam, 8},
		{PlanEnterprise, 12},
	}
	for _, tc := range cases {
		tenant := Tenant{ID: "t-" + string(tc.tier), DisplayName: string(tc.tier), Plan: tc.tier, StorageQuotaGB: 1}
		if _, err := s.UpsertTenant(ctx, tenant); err != nil {
			t.Fatalf("seed tenant %s: %v", tc.tier, err)
		}
		res, err := s.ResolveSkills(ctx, tenant.ID)
		if err != nil {
			t.Fatalf("resolve %s: %v", tc.tier, err)
		}
		// BOOP-343 follow-up: the receiver returns the full
		// eligible menu and the tier's ceiling; the runner applies
		// the ceiling (pinned in the runner suite, not here).
		if len(res.Skills) != 30 {
			t.Errorf("%s: menu = %d, want 30 (the full eligible set)", tc.tier, len(res.Skills))
		}
		if res.Quota != tc.count {
			t.Errorf("%s: quota = %d, want %d", tc.tier, res.Quota, tc.count)
		}
	}
}

// Disable-one-removes-it: a disabled skill never lands in
// the resolved set.
func TestResolveSkills_DisabledRemoved(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSkillCatalog(t, s, ctx, 10)
	if _, err := s.PatchSkill(ctx, "skill-a", SkillPatch{Enabled: boolPtr(false)}); err != nil {
		t.Fatalf("disable: %v", err)
	}
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "acme", Plan: PlanEnterprise, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	res, err := s.ResolveSkills(ctx, "acme")
	if err != nil {
		t.Fatal(err)
	}
	for _, sk := range res.Skills {
		if sk.Name == "skill-a" {
			t.Fatal("disabled skill resolved anyway")
		}
	}
	if len(res.Skills) != 9 {
		t.Errorf("resolved %d, want 9 (10 minus the disabled one)", len(res.Skills))
	}
}

// The allow-list bounds the menu; the quota is the dispatch
// ceiling, not a menu cap (BOOP-343 follow-up).
func TestResolveSkills_AllowListAndCeiling(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSkillCatalog(t, s, ctx, 10)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	cfg := DefaultTenantConfig("acme")
	// Solo ceiling is 3; the allow-list names 6.
	cfg.DefaultSkillSet = []string{"skill-a", "skill-b", "skill-c", "skill-d", "skill-e", "skill-f"}
	if _, err := s.UpsertTenantConfig(ctx, cfg); err != nil {
		t.Fatal(err)
	}
	res, err := s.ResolveSkills(ctx, "acme")
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Skills) != 6 {
		t.Errorf("menu = %d, want 6 (the allow-list; the quota caps dispatch, not the menu)", len(res.Skills))
	}
	if res.Quota != 3 {
		t.Errorf("quota = %d, want 3 (the solo ceiling)", res.Quota)
	}
	// And the allow-list EXCLUDES a skill outside it regardless
	// of how much ceiling room a higher tier has.
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "big", DisplayName: "big", Plan: PlanEnterprise, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	cfg2 := DefaultTenantConfig("big")
	cfg2.DefaultSkillSet = []string{"skill-a"}
	if _, err := s.UpsertTenantConfig(ctx, cfg2); err != nil {
		t.Fatal(err)
	}
	res2, err := s.ResolveSkills(ctx, "big")
	if err != nil {
		t.Fatal(err)
	}
	if len(res2.Skills) != 1 || res2.Skills[0].Name != "skill-a" {
		t.Errorf("allow-list ignored: got %d skills", len(res2.Skills))
	}
}

// Tier gating: a team-tier skill is invisible to a solo
// tenant's resolution and present for a team tenant.
func TestResolveSkills_TierGatedSkill(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSkillCatalog(t, s, ctx, 5)
	// A team-only premium skill.
	fixtures := []SkillSeedEntry{{
		Name: "premium", DisplayName: "Premium", Description: "d",
		Bucket: "correctness", Effort: 3, File: "premium.md",
		PromptTemplate: struct {
			Name         string   `json:"name"`
			Role         string   `json:"role"`
			SystemPrompt string   `json:"system_prompt"`
			OutputSchema any      `json:"output_schema"`
			Examples     []string `json:"examples"`
		}{Name: "premium", Role: "r", SystemPrompt: "sp"},
		TierMin: "team", MaxConcurrency: 4,
	}}
	if err := s.SeedSkills(ctx, fixtures); err != nil {
		t.Fatal(err)
	}

	if _, err := s.UpsertTenant(ctx, Tenant{ID: "solo-tenant", DisplayName: "s", Plan: PlanSolo, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	resSolo, err := s.ResolveSkills(ctx, "solo-tenant")
	if err != nil {
		t.Fatal(err)
	}
	for _, sk := range resSolo.Skills {
		if sk.Name == "premium" {
			t.Fatal("solo tenant resolved a team-tier skill")
		}
	}

	if _, err := s.UpsertTenant(ctx, Tenant{ID: "team-tenant", DisplayName: "t", Plan: PlanTeam, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	resTeam, err := s.ResolveSkills(ctx, "team-tenant")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, sk := range resTeam.Skills {
		if sk.Name == "premium" {
			found = true
		}
	}
	if !found {
		t.Error("team tenant's resolution missing the premium skill")
	}
}

// The seed is idempotent AND never clobbers a patched row
// (an admin-disabled skill stays disabled across re-seeds).
func TestSeedSkills_IdempotentAndNonClobbering(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedSkillCatalog(t, s, ctx, 3)
	disabled := false
	if _, err := s.PatchSkill(ctx, "skill-a", SkillPatch{Enabled: &disabled}); err != nil {
		t.Fatal(err)
	}
	// Re-seed the same catalog.
	seedSkillCatalog(t, s, ctx, 3)
	sk, err := s.GetSkill(ctx, "skill-a")
	if err != nil {
		t.Fatal(err)
	}
	if sk.Enabled {
		t.Error("re-seed clobbered the admin's disable")
	}
	skills, err := s.ListSkills(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(skills) != 3 {
		t.Errorf("skills = %d, want 3 (the seed is not an upsert)", len(skills))
	}
}

func boolPtr(b bool) *bool { return &b }
