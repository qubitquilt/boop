package store

// BOOP-1370 tests: the packet set. The receiver resolves the concern
// bundles a tenant's tier may dispatch and the packet ceiling that
// bounds how many packets one review dispatches.
//
// The rules the tests pin:
//   - the ladder counts packets (solo 3, power_solo 5, team 8,
//     enterprise 12);
//   - a bundle row the runner's catalog no longer has never
//     resolves, so a stale row cannot reach a Job;
//   - a disabled bundle never resolves;
//   - a bundle the tenant's tier may not run drops out, and a bundle
//     with some runnable skills keeps only those;
//   - the tenant's allow-list bounds the set;
//   - the always-on bundles are named, because they spend a packet
//     slot on every review that touches the contract kinds they
//     cover.

import (
	"context"
	"testing"
)

// seedBundleSkills plants the skills a bundle carries, at the given
// tier floor. The bundle membership names catalog skills; the skills
// table is what carries the tier floor and the enabled flag, so a
// test has to plant both sides.
func seedBundleSkills(t *testing.T, s *Store, ctx context.Context, names []string, tierMin string) {
	t.Helper()
	fixtures := make([]SkillSeedEntry, 0, len(names))
	for _, name := range names {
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
			TierMin: tierMin, MaxConcurrency: 4,
		})
	}
	if err := s.SeedSkills(ctx, fixtures); err != nil {
		t.Fatalf("seed the bundle skills: %v", err)
	}
}

// seedCatalogBundles seeds the catalog's bundles and the skills they
// carry, so every bundle is runnable at every tier.
func seedCatalogBundles(t *testing.T, s *Store, ctx context.Context) []ConcernBundleSeedEntry {
	t.Helper()
	entries := bundleSeedEntries(t)
	if err := s.SeedConcernBundles(ctx, entries); err != nil {
		t.Fatalf("seed the bundles: %v", err)
	}
	for _, e := range entries {
		seedBundleSkills(t, s, ctx, e.Skills, "solo")
	}
	return entries
}

// packetSetNames returns the resolved bundle names, for the
// comparisons the tests below make.
func packetSetNames(set PacketSet) map[string]PacketBundle {
	out := map[string]PacketBundle{}
	for _, b := range set.Bundles {
		out[b.Name] = b
	}
	return out
}

// The ladder counts packets: solo 3, power_solo 5, team 8,
// enterprise 12. The number is the tier's packet budget for one
// review.
func TestResolvePacketSet_TheLadderCountsPackets(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedCatalogBundles(t, s, ctx)

	cases := []struct {
		tier    TenantPlan
		ceiling int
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
		set, err := s.ResolvePacketSet(ctx, tenant.ID)
		if err != nil {
			t.Fatalf("resolve %s: %v", tc.tier, err)
		}
		if set.PacketCeiling != tc.ceiling {
			t.Errorf("%s: packet ceiling = %d, want %d", tc.tier, set.PacketCeiling, tc.ceiling)
		}
		if set.Plan != string(tc.tier) {
			t.Errorf("%s: plan = %q, want %q", tc.tier, set.Plan, tc.tier)
		}
	}
}

// The set carries the catalog's bundles, each with the question it
// answers, the contract kinds it applies to, its always-on flag, and
// the skills it dispatches.
func TestResolvePacketSet_CarriesTheCatalog(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := seedCatalogBundles(t, s, ctx)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "acme", Plan: PlanEnterprise, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	set, err := s.ResolvePacketSet(ctx, "acme")
	if err != nil {
		t.Fatal(err)
	}
	got := packetSetNames(set)
	if len(got) != len(entries) {
		t.Fatalf("bundles = %d, want %d", len(got), len(entries))
	}
	for _, e := range entries {
		b, ok := got[e.Name]
		if !ok {
			t.Errorf("the bundle %s did not resolve", e.Name)
			continue
		}
		if b.QuestionKind != e.QuestionKind {
			t.Errorf("%s: question kind = %q, want %q", e.Name, b.QuestionKind, e.QuestionKind)
		}
		if b.AlwaysOn != e.AlwaysOn {
			t.Errorf("%s: always-on = %v, want %v", e.Name, b.AlwaysOn, e.AlwaysOn)
		}
		if len(b.ContractKinds) != len(e.ContractKinds) {
			t.Errorf("%s: contract kinds = %v, want %v", e.Name, b.ContractKinds, e.ContractKinds)
		}
		if len(b.Skills) != len(e.Skills) {
			t.Errorf("%s: skills = %v, want %v", e.Name, b.Skills, e.Skills)
		}
	}
}

// The always-on bundles are named: they apply to every contract of
// the kinds they cover, so they spend a packet slot on a review that
// touches those contracts.
func TestResolvePacketSet_NamesTheAlwaysOnBundles(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := seedCatalogBundles(t, s, ctx)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	set, err := s.ResolvePacketSet(ctx, "acme")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{}
	for _, e := range entries {
		if e.AlwaysOn {
			want = append(want, e.Name)
		}
	}
	if len(want) == 0 {
		t.Fatal("the catalog marks no bundle always-on")
	}
	if len(set.AlwaysOn) != len(want) {
		t.Fatalf("always-on = %v, want %v", set.AlwaysOn, want)
	}
	for _, name := range want {
		found := false
		for _, got := range set.AlwaysOn {
			if got == name {
				found = true
			}
		}
		if !found {
			t.Errorf("the always-on bundle %s is not named", name)
		}
	}
}

// A stale bundle row — one the runner's catalog no longer has —
// never resolves, so a stale row cannot reach a Job.
func TestResolvePacketSet_DropsAStaleRow(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedCatalogBundles(t, s, ctx)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "acme", Plan: PlanEnterprise, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO concern_bundles (name, question_kind, description, contract_kinds, always_on, enabled)
		VALUES ('retired-bundle', 'failure', '', '[]'::jsonb, FALSE, TRUE)
	`); err != nil {
		t.Fatalf("insert the stale row: %v", err)
	}
	set, err := s.ResolvePacketSet(ctx, "acme")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := packetSetNames(set)["retired-bundle"]; ok {
		t.Error("a stale bundle row resolved")
	}
}

// A disabled bundle does not resolve either: the flag is the
// operator's switch.
func TestResolvePacketSet_DropsADisabledBundle(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := seedCatalogBundles(t, s, ctx)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "acme", Plan: PlanEnterprise, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.ExecContext(ctx,
		`UPDATE concern_bundles SET enabled = FALSE WHERE name = $1`, entries[0].Name); err != nil {
		t.Fatalf("disable the bundle: %v", err)
	}
	set, err := s.ResolvePacketSet(ctx, "acme")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := packetSetNames(set)[entries[0].Name]; ok {
		t.Errorf("the disabled bundle %s resolved", entries[0].Name)
	}
	if len(set.Bundles) != len(entries)-1 {
		t.Errorf("bundles = %d, want %d", len(set.Bundles), len(entries)-1)
	}
}

// A bundle the tenant's tier may not run drops out: its skills sit
// above the tier, so it has nothing to dispatch.
func TestResolvePacketSet_DropsABundleAboveTheTier(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := seedCatalogBundles(t, s, ctx)
	// One bundle's skills move to the team floor.
	premium := entries[0]
	for _, name := range premium.Skills {
		if _, err := s.db.ExecContext(ctx,
			`UPDATE skills SET tier_min = 'team' WHERE name = $1`, name); err != nil {
			t.Fatalf("raise the tier floor: %v", err)
		}
	}
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "solo-tenant", DisplayName: "s", Plan: PlanSolo, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	set, err := s.ResolvePacketSet(ctx, "solo-tenant")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := packetSetNames(set)[premium.Name]; ok {
		t.Errorf("the bundle %s resolved for a solo tenant", premium.Name)
	}
	// The team tenant sees it.
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "team-tenant", DisplayName: "t", Plan: PlanTeam, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	teamSet, err := s.ResolvePacketSet(ctx, "team-tenant")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := packetSetNames(teamSet)[premium.Name]; !ok {
		t.Errorf("the bundle %s did not resolve for a team tenant", premium.Name)
	}
}

// A disabled skill drops out of its bundle: the packet carries the
// skills that may run.
func TestResolvePacketSet_DropsADisabledSkill(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := seedCatalogBundles(t, s, ctx)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "acme", Plan: PlanEnterprise, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.PatchSkill(ctx, entries[0].Skills[0], SkillPatch{Enabled: boolPtr(false)}); err != nil {
		t.Fatalf("disable the skill: %v", err)
	}
	set, err := s.ResolvePacketSet(ctx, "acme")
	if err != nil {
		t.Fatal(err)
	}
	b, ok := packetSetNames(set)[entries[0].Name]
	if !ok {
		t.Fatalf("the bundle %s did not resolve", entries[0].Name)
	}
	for _, name := range b.Skills {
		if name == entries[0].Skills[0] {
			t.Error("a disabled skill resolved into its bundle")
		}
	}
	if len(b.Skills) != len(entries[0].Skills)-1 {
		t.Errorf("skills = %v, want %d of them", b.Skills, len(entries[0].Skills)-1)
	}
}

// The tenant's allow-list bounds the set: a bundle with no allowed
// skill drops out of it.
func TestResolvePacketSet_TheAllowListBoundsTheSet(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	entries := seedCatalogBundles(t, s, ctx)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "acme", DisplayName: "acme", Plan: PlanEnterprise, StorageQuotaGB: 1}); err != nil {
		t.Fatal(err)
	}
	cfg := DefaultTenantConfig("acme")
	// One bundle's skills stay; every other bundle's skills are out.
	cfg.DefaultSkillSet = entries[0].Skills
	if _, err := s.UpsertTenantConfig(ctx, cfg); err != nil {
		t.Fatal(err)
	}
	set, err := s.ResolvePacketSet(ctx, "acme")
	if err != nil {
		t.Fatal(err)
	}
	got := packetSetNames(set)
	if len(got) != 1 {
		t.Fatalf("bundles = %d, want 1 (the allow-list)", len(got))
	}
	if _, ok := got[entries[0].Name]; !ok {
		t.Errorf("the allowed bundle %s did not resolve", entries[0].Name)
	}
}

// An unknown tenant fails closed: the resolution is an error, never
// an empty set that reads as a success.
func TestResolvePacketSet_UnknownTenantFails(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.ResolvePacketSet(ctx, "nobody"); err == nil {
		t.Fatal("an unknown tenant resolved a packet set")
	}
}
