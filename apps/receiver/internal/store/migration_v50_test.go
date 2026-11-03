package store

// The v50 backfill is what un-wedges a row that has been sitting in
// "provisioning" since before the column existed: it stamps the age the
// reconciler compares against its grace, and without it the row keeps
// reading as an in-flight onboarding forever.
//
// A fresh Open migrates an EMPTY tenant_repos table, so the backfill's
// predicate matches zero rows everywhere else this suite runs. The only
// path that exercises it is an upgrade that already has data, so the
// test rewinds a populated schema to pre-v50, re-applies, and asserts
// the clock landed on the in-flight row and nowhere else.

import (
	"context"
	"os"
	"testing"
	"time"
)

func TestV50_BackfillsProvisioningSince(t *testing.T) {
	base := os.Getenv(EnvTestDatabaseURL)
	if base == "" {
		t.Fatalf("%s is required", EnvTestDatabaseURL)
	}
	schema := testSchemaName(t)
	admin, err := OpenAdmin(context.Background(), base)
	if err != nil {
		t.Fatalf("admin open: %v", err)
	}
	defer admin.Close()
	ctx := context.Background()
	if _, err := admin.ExecContext(ctx, `CREATE SCHEMA IF NOT EXISTS `+schema); err != nil {
		t.Fatalf("create schema: %v", err)
	}
	t.Cleanup(func() {
		_, _ = admin.ExecContext(context.Background(), `DROP SCHEMA IF EXISTS `+schema+` CASCADE`)
	})

	s1, err := Open(ctx, dsnWithSchema(base, schema))
	if err != nil {
		t.Fatalf("first open: %v", err)
	}
	if _, err := s1.UpsertTenant(ctx, sampleTenant("acme", "Acme", PlanSolo)); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	inFlight := sampleTenantRepo("acme", "alpha", "boop")
	inFlight.OnboardingState = OnboardingProvisioning
	if _, err := s1.UpsertTenantRepo(ctx, inFlight); err != nil {
		t.Fatalf("seed provisioning row: %v", err)
	}
	settled := sampleTenantRepo("acme", "beta", "site")
	settled.OnboardingState = OnboardingReady
	if _, err := s1.UpsertTenantRepo(ctx, settled); err != nil {
		t.Fatalf("seed ready row: %v", err)
	}

	// The pre-v50 shape: two rows, no provisioning_since column, and a
	// schema_migrations ledger that says v49. Both rows therefore lose
	// their clock, which is exactly what an upgrading deployment has.
	if _, err := s1.db.ExecContext(ctx, `ALTER TABLE tenant_repos DROP COLUMN provisioning_since`); err != nil {
		t.Fatalf("rewind column: %v", err)
	}
	if _, err := s1.db.ExecContext(ctx, `DELETE FROM schema_migrations WHERE version >= 50`); err != nil {
		t.Fatalf("rewind schema_migrations: %v", err)
	}
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(ctx, dsnWithSchema(base, schema))
	if err != nil {
		t.Fatalf("re-open (v50 migration): %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })

	has, err := hasColumn(ctx, s2.db, "tenant_repos", "provisioning_since")
	if err != nil {
		t.Fatalf("hasColumn: %v", err)
	}
	if !has {
		t.Fatal("tenant_repos.provisioning_since missing after v50")
	}

	got, err := s2.GetTenantRepo(ctx, "acme", "alpha", "boop")
	if err != nil {
		t.Fatalf("get provisioning row: %v", err)
	}
	if got.ProvisioningSince == nil {
		t.Fatal("provisioning row has no age after the v50 backfill; the reconciler can never fail it")
	}
	if age := time.Since(*got.ProvisioningSince); age < 0 || age > time.Minute {
		t.Errorf("provisioning_since = %v, want the migration's own clock", *got.ProvisioningSince)
	}

	// A row that already reached ready must not be given an age: the
	// only consumer treats a stamped provisioning row with no init Job
	// as a failed attempt.
	got, err = s2.GetTenantRepo(ctx, "acme", "beta", "site")
	if err != nil {
		t.Fatalf("get ready row: %v", err)
	}
	if got.ProvisioningSince != nil {
		t.Errorf("ready row stamped with provisioning_since = %v, want nil", got.ProvisioningSince)
	}
}
