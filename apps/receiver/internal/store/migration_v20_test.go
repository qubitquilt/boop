package store

// BOOP-46: the v20 migration adds tenants.allowed_cli_client_ids
// and backfills the well-known CLI client id for existing rows.
// BOOP-47 port: the rewind path deletes the column and the
// schema_migrations row, then re-runs the migration inside the
// same schema.

import (
	"context"
	"os"
	"testing"
	"time"
)

func TestV20_BackfillAndRoundTrip(t *testing.T) {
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
	if _, err := s1.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}

	// Simulate a pre-v20 database: drop the column and delete
	// the schema_migrations row so the next Open re-runs
	// migrateV20 against a populated tenants table — exactly
	// the shape an upgrading deployment has.
	if _, err := s1.db.ExecContext(ctx, `ALTER TABLE tenants DROP COLUMN allowed_cli_client_ids`); err != nil {
		t.Fatalf("drop column: %v", err)
	}
	// BOOP-1370 renamed the tier ceiling column in v70, so the
	// schema this rewind presents must be the pre-v70 shape: the
	// re-run of v22 seeds the ladder with the old column name, and
	// v70 renames it again on the way up. An upgrading deployment
	// runs the same chain.
	if _, err := s1.db.ExecContext(ctx, `
		ALTER TABLE tier_skill_quotas
			RENAME COLUMN max_packets_per_review TO max_skills_per_review
	`); err != nil {
		t.Fatalf("restore the pre-v70 ceiling column: %v", err)
	}
	// Rewind past v20 so the re-open re-applies it. The
	// later migrations (v21+) re-run too — their addColumn
	// guards make that a no-op, matching the real upgrade
	// path.
	if _, err := s1.db.ExecContext(ctx, `DELETE FROM schema_migrations WHERE version >= 20`); err != nil {
		t.Fatalf("rewind schema_migrations: %v", err)
	}
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(ctx, dsnWithSchema(base, schema))
	if err != nil {
		t.Fatalf("re-open (v20 migration): %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })

	got, err := s2.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if len(got.AllowedCLIClientIDs) != 1 || got.AllowedCLIClientIDs[0] != WellKnownCLIClientID {
		t.Errorf("backfilled allow-list = %v, want [%q]", got.AllowedCLIClientIDs, WellKnownCLIClientID)
	}

	// Round trip: an explicit allow-list survives upsert +
	// read, including a narrowed (revoked) list.
	got.AllowedCLIClientIDs = []string{"other-cli"}
	if _, err := s2.UpsertTenant(ctx, got); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	after, err := s2.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if len(after.AllowedCLIClientIDs) != 1 || after.AllowedCLIClientIDs[0] != "other-cli" {
		t.Errorf("allow-list after revoke = %v, want [other-cli]", after.AllowedCLIClientIDs)
	}
}
