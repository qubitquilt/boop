package store

// #461 tests: migration v83 lands the flat no-seat ladder.
// Tenant plans remap by price anchor (solo->team at a locked
// $15 override, power_solo->team, team->business); quota
// keys and tier floors remap by rung (solo->free,
// power_solo->team, team->business) so a migrated solo
// tenant keeps the starter ceiling.

import (
	"testing"
)

func TestV83_RemapsPlansQuotasAndTierFloors(t *testing.T) {
	ctx, dsn := openMigrationSchema(t)
	s1, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("first open: %v", err)
	}
	// Seed pre-v83 rows by hand: the plan column is free text,
	// so old values can be written directly.
	for _, q := range []string{
		`INSERT INTO tenants (id, display_name, plan, created_at, updated_at)
			VALUES ('old-solo', 'Old Solo', 'solo', now(), now()),
			       ('old-power', 'Old Power', 'power_solo', now(), now()),
			       ('old-team', 'Old Team', 'team', now(), now()),
			       ('old-ent', 'Old Ent', 'enterprise', now(), now())`,
		`INSERT INTO skills (name, display_name, description, bucket, effort, file, prompt_template, tier_min, max_concurrency, enabled)
			VALUES ('v83-skill', 'V83', 'd', 'b', 1, 'f.md', '{}'::jsonb, 'power_solo', 1, 1)`,
		`INSERT INTO personas (id, display_name, description, body, tier_min, created_at, updated_at)
			VALUES ('v83-persona', 'V83', 'd', '{}'::jsonb, 'solo', now(), now())`,
		// Restore the pre-v83 quota ladder and drop the rerun
		// marker: the fixture has to look like a database that
		// never ran v83.
		`DROP TABLE IF EXISTS pricing_ladder_marker`,
		`DELETE FROM tier_skill_quotas`,
		`INSERT INTO tier_skill_quotas (tier, max_packets_per_review, description) VALUES
			('solo', 3, 'three packets per review'),
			('power_solo', 5, 'five packets per review'),
			('team', 8, 'eight packets per review'),
			('enterprise', 12, 'twelve packets per review')`,
	} {
		if _, err := s1.db.ExecContext(ctx, q); err != nil {
			t.Fatalf("seed legacy rows: %v", err)
		}
	}
	if _, err := s1.db.ExecContext(ctx,
		`DELETE FROM schema_migrations WHERE version >= 83`); err != nil {
		t.Fatalf("rewind below v83: %v", err)
	}
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("re-open (v83 migration): %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })

	cases := []struct {
		id        string
		wantPlan  TenantPlan
		wantPrice int
	}{
		{"old-solo", PlanTeam, 15},    // grandfathered
		{"old-power", PlanTeam, 100},  // ladder price, no override
		{"old-team", PlanBusiness, 400},
		{"old-ent", PlanEnterprise, 0},
	}
	for _, tc := range cases {
		tn, err := s2.GetTenant(ctx, tc.id)
		if err != nil {
			t.Fatalf("read %s: %v", tc.id, err)
		}
		if tn.Plan != tc.wantPlan {
			t.Errorf("%s: plan = %q, want %q", tc.id, tn.Plan, tc.wantPlan)
		}
		if got := tn.EffectiveMonthlyPriceUSD(); got != tc.wantPrice {
			t.Errorf("%s: effective price = %d, want %d", tc.id, got, tc.wantPrice)
		}
	}
	solo, _ := s2.GetTenant(ctx, "old-solo")
	if solo.PriceOverrideUSD == nil || *solo.PriceOverrideUSD != 15 {
		t.Errorf("old-solo override = %v, want 15", solo.PriceOverrideUSD)
	}
	power, _ := s2.GetTenant(ctx, "old-power")
	if power.PriceOverrideUSD != nil {
		t.Errorf("old-power override = %v, want NULL (ladder price)", *power.PriceOverrideUSD)
	}

	// Quota keys by rung, not by tenant plan: the solo rung's
	// 3 lives under 'free' now.
	for tier, want := range map[TenantPlan]int{PlanFree: 3, PlanTeam: 5, PlanBusiness: 8, PlanEnterprise: 12} {
		q, err := s2.GetTierPacketQuota(ctx, tier)
		if err != nil {
			t.Fatalf("quota %s: %v", tier, err)
		}
		if q.MaxPacketsPerReview != want {
			t.Errorf("quota %s = %d, want %d", tier, q.MaxPacketsPerReview, want)
		}
	}

	// Tier floors remapped by rung.
	sk, err := s2.GetSkill(ctx, "v83-skill")
	if err != nil {
		t.Fatalf("read skill: %v", err)
	}
	if sk.TierMin != PlanTeam {
		t.Errorf("skill tier_min = %q, want team (power_solo rung)", sk.TierMin)
	}
	per, err := s2.GetPersona(ctx, "v83-persona")
	if err != nil {
		t.Fatalf("read persona: %v", err)
	}
	if per.TierMin != PlanFree {
		t.Errorf("persona tier_min = %q, want free (solo rung)", per.TierMin)
	}
}
