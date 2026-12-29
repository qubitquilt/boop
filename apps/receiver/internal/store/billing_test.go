package store

// #464 tests: the stored billing mode, its v84 defaulting
// (key/profile substrate -> byok, else platform), and the
// platform-token allowance gate (Team $50 / Business $200,
// hard stop).

import (
	"context"
	"testing"
	"time"
)

func TestEffectiveBillingMode(t *testing.T) {
	cases := []struct {
		name string
		tn   Tenant
		want BillingMode
	}{
		{"free is always byok", Tenant{Plan: PlanFree}, BillingModeBYOK},
		{"free ignores stored platform", Tenant{Plan: PlanFree, BillingMode: BillingModePlatform}, BillingModeBYOK},
		{"paid default is platform", Tenant{Plan: PlanTeam}, BillingModePlatform},
		{"paid stored byok", Tenant{Plan: PlanTeam, BillingMode: BillingModeBYOK}, BillingModeBYOK},
		{"paid stored platform", Tenant{Plan: PlanBusiness, BillingMode: BillingModePlatform}, BillingModePlatform},
	}
	for _, tc := range cases {
		if got := tc.tn.EffectiveBillingMode(); got != tc.want {
			t.Errorf("%s: %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestV84_BillingModeBackfill(t *testing.T) {
	ctx, dsn := openMigrationSchema(t)
	s1, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("first open: %v", err)
	}
	for _, q := range []string{
		`INSERT INTO tenants (id, display_name, plan, openrouter_api_key_enc, created_at, updated_at)
			VALUES ('with-key', 'With Key', 'team', '\xdeadbeef', now(), now()),
			       ('no-key', 'No Key', 'team', NULL, now(), now())`,
		`INSERT INTO tenant_provider_profiles (tenant_id, slot, provider, model, updated_at, updated_by)
			VALUES ('with-key', 'review', 'openrouter', 'm', now(), 'test')`,
		`INSERT INTO tenants (id, display_name, plan, created_at, updated_at)
			VALUES ('with-profile', 'With Profile', 'team', now(), now()),
			       ('with-secret', 'With Secret', 'team', now(), now())`,
		`INSERT INTO tenant_secrets (tenant_id, kind, enc, fingerprint, rotated_at, updated_by)
			VALUES ('with-secret', 'openrouter', '\xdeadbeef', 'fp', now(), 'test')`,
		`INSERT INTO tenant_provider_profiles (tenant_id, slot, provider, model, updated_at, updated_by)
			VALUES ('with-profile', 'review', 'openrouter', 'm', now(), 'test')`,
		`UPDATE tenants SET billing_mode = NULL`,
	} {
		if _, err := s1.db.ExecContext(ctx, q); err != nil {
			t.Fatalf("seed legacy rows: %v", err)
		}
	}
	if _, err := s1.db.ExecContext(ctx,
		`DELETE FROM schema_migrations WHERE version >= 84`); err != nil {
		t.Fatalf("rewind below v84: %v", err)
	}
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("re-open (v84 migration): %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })

	for id, want := range map[string]BillingMode{
		"with-key":     BillingModeBYOK,
		"with-profile": BillingModeBYOK,
		"no-key":       BillingModePlatform,
		"with-secret":  BillingModeBYOK,
	} {
		tn, err := s2.GetTenant(ctx, id)
		if err != nil {
			t.Fatalf("read %s: %v", id, err)
		}
		if tn.BillingMode != want {
			t.Errorf("%s: billing_mode = %q, want %q", id, tn.BillingMode, want)
		}
	}
}

func TestPlatformBudgetFor_Gate(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)

	team := Tenant{ID: "teamco", DisplayName: "TeamCo", Plan: PlanTeam, BillingMode: BillingModePlatform}
	if _, err := s.UpsertTenant(ctx, team); err != nil {
		t.Fatalf("seed team tenant: %v", err)
	}
	// No spend yet: under the $50 Team allowance.
	b, err := s.PlatformBudgetFor(ctx, team, now)
	if err != nil {
		t.Fatalf("budget: %v", err)
	}
	if b.Exhausted || b.BudgetUSD != 50 {
		t.Errorf("budget = %+v, want $50 open", b)
	}

	// Seed one run + telemetry past the allowance.
	runID := "boop-teamco-billinggate-00000"
	if _, err := s.UpsertRun(ctx, Run{
		ID: runID, Owner: "teamco", Repo: "app", PRNumber: 1,
		CommitSHA: "0000000", BaseRef: "main", ReviewNumber: 1,
		Status: StatusSucceeded, TenantID: "teamco",
		StartedAt: monthStart.Add(time.Hour), CreatedAt: monthStart, UpdatedAt: monthStart,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if err := s.RecordTelemetry(ctx, Telemetry{RunID: runID, Model: "test/model", CostUSD: 75}); err != nil {
		t.Fatalf("seed telemetry: %v", err)
	}

	b, err = s.PlatformBudgetFor(ctx, team, now)
	if err != nil {
		t.Fatalf("budget after spend: %v", err)
	}
	if !b.Exhausted || b.SpentUSD != 75 {
		t.Errorf("budget = %+v, want exhausted at $75 spent", b)
	}

	// BYOK spend never drew on the platform allowance, so it
	// must not count toward it either: a $1,000 BYOK month
	// followed by a switch to platform leaves the gate
	// reading only the $75 of platform spend.
	byokRunID := "boop-teamco-billinggate-byok0"
	if _, err := s.UpsertRun(ctx, Run{
		ID: byokRunID, Owner: "teamco", Repo: "app", PRNumber: 2,
		CommitSHA: "0000000", BaseRef: "main", ReviewNumber: 1,
		Status: StatusSucceeded, TenantID: "teamco",
		StartedAt: monthStart.Add(time.Hour), CreatedAt: monthStart, UpdatedAt: monthStart,
	}); err != nil {
		t.Fatalf("seed byok run: %v", err)
	}
	if err := s.RecordTelemetry(ctx, Telemetry{RunID: byokRunID, Model: "test/model", CostUSD: 1000, IsByok: true}); err != nil {
		t.Fatalf("seed byok telemetry: %v", err)
	}
	b, err = s.PlatformBudgetFor(ctx, team, now)
	if err != nil {
		t.Fatalf("budget after byok spend: %v", err)
	}
	if b.SpentUSD != 75 {
		t.Errorf("budget spent = %v, want 75 (platform rows only; BYOK $1000 excluded)", b.SpentUSD)
	}

	// BYOK mode is never gated by the allowance.
	byokTeam := team
	byokTeam.BillingMode = BillingModeBYOK
	b, err = s.PlatformBudgetFor(ctx, byokTeam, now)
	if err != nil {
		t.Fatalf("budget byok: %v", err)
	}
	if b.Exhausted {
		t.Errorf("byok tenant exhausted: %+v", b)
	}

	// Enterprise's 0 budget is the per-contract sentinel:
	// never exhausted by the ladder gate.
	ent := Tenant{ID: "entco", DisplayName: "EntCo", Plan: PlanEnterprise, BillingMode: BillingModePlatform}
	b, err = s.PlatformBudgetFor(ctx, ent, now)
	if err != nil {
		t.Fatalf("budget enterprise: %v", err)
	}
	if b.Exhausted || b.BudgetUSD != 0 {
		t.Errorf("enterprise budget = %+v, want open per-contract", b)
	}
}

// The #461 grandfather lock applies only while the tenant
// is on Team (the plan the solo->team migration stamped):
// a lock left on a row re-stamped to another plan must not
// price that row.
func TestEffectiveMonthlyPriceUSD_GrandfatherScope(t *testing.T) {
	override := 15
	cases := []struct {
		name string
		tn   Tenant
		want int
	}{
		{"team with lock", Tenant{Plan: PlanTeam, PriceOverrideUSD: &override}, 15},
		{"team without lock", Tenant{Plan: PlanTeam}, 100},
		{"free with stale lock", Tenant{Plan: PlanFree, PriceOverrideUSD: &override}, 0},
		{"business with stale lock", Tenant{Plan: PlanBusiness, PriceOverrideUSD: &override}, 400},
	}
	for _, tc := range cases {
		if got := tc.tn.EffectiveMonthlyPriceUSD(); got != tc.want {
			t.Errorf("%s: price = %d, want %d", tc.name, got, tc.want)
		}
	}
}

func TestTenantHasBYOK(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "plain", DisplayName: "plain", Plan: PlanTeam}); err != nil {
		t.Fatalf("seed plain: %v", err)
	}
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "keyed", DisplayName: "keyed", Plan: PlanFree, OpenRouterAPIKeyEnc: []byte("enc")}); err != nil {
		t.Fatalf("seed keyed: %v", err)
	}
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "profiled", DisplayName: "profiled", Plan: PlanFree}); err != nil {
		t.Fatalf("seed profiled: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenant_provider_profiles (tenant_id, slot, provider, model, updated_at, updated_by)
		VALUES ('profiled', 'review', 'openrouter', 'm', now(), 'test')`); err != nil {
		t.Fatalf("seed profile: %v", err)
	}
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "secreted", DisplayName: "secreted", Plan: PlanFree}); err != nil {
		t.Fatalf("seed secreted: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tenant_secrets (tenant_id, kind, enc, fingerprint, rotated_at, updated_by)
		VALUES ('secreted', 'openrouter', '\xdeadbeef', 'fp', now(), 'test')`); err != nil {
		t.Fatalf("seed profile: %v", err)
	}

	for id, want := range map[string]bool{"plain": false, "keyed": true, "profiled": true, "secreted": true} {
		got, err := s.TenantHasBYOK(ctx, id)
		if err != nil {
			t.Fatalf("hasBYOK %s: %v", id, err)
		}
		if got != want {
			t.Errorf("%s: TenantHasBYOK = %v, want %v", id, got, want)
		}
	}
}
