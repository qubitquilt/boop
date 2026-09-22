package store

// BOOP-289: the v20 migration adds tenants.allowed_cli_client_ids
// and backfills the well-known CLI client id for existing rows.

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

func TestV20_BackfillAndRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "boop.db")

	// Simulate a pre-v20 database: open (which migrates to
	// current), drop the column, and rewind user_version so
	// the next Open re-runs migrateV20 against a populated
	// tenants table — exactly the shape an upgrading
	// deployment has.
	s1, err := Open(path)
	if err != nil {
		t.Fatalf("first open: %v", err)
	}
	ctx := context.Background()
	if _, err := s1.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := s1.db.ExecContext(ctx, `ALTER TABLE tenants DROP COLUMN allowed_cli_client_ids`); err != nil {
		t.Fatalf("drop column (SQLite >= 3.35 required): %v", err)
	}
	if _, err := s1.db.ExecContext(ctx, `PRAGMA user_version = 19`); err != nil {
		t.Fatalf("rewind user_version: %v", err)
	}
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(path)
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
