package store

// BOOP-370: the v28 migration promotes tracked_prs to prs and
// widens it with the GitHub facts a PR detail header reads.
//
// The exit criterion is the upgrade path, not the fresh
// database: a fresh Open creates tracked_prs at v14 and
// renames it at v28 inside one boot, which proves nothing about
// a deployment that already has rows. So the test rewinds a
// populated schema to pre-v28, re-applies, and asserts the rows
// survive under the new name with the new columns present.

import (
	"context"
	"os"
	"testing"
	"time"
)

// v28Columns are the columns migrateV28 adds to the renamed
// table. All nullable, none defaulted: a NULL means "not
// fetched yet" (BOOP-373 populates them).
var v28Columns = []string{
	"body", "draft", "mergeable", "mergeable_state",
	"additions", "deletions", "changed_files", "commits",
	"review_comments", "labels", "requested_reviewers",
	"author_association", "merged_at", "closed_at",
	"github_updated_at", "first_reviewed_at",
}

func TestV28_PromotesTrackedPRsAndWidens(t *testing.T) {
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
	seeded, err := s1.UpsertPR(ctx, PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: "abc123", BaseSHA: "def456", AuthorLogin: "alice",
		AuthorUserID: 4242, Title: "a title", State: PRStateOpen,
	})
	if err != nil {
		t.Fatalf("seed pr: %v", err)
	}

	// Rewind the rename and the new columns so the next Open
	// re-runs migrateV28 against populated data — exactly the
	// shape an upgrading deployment has. Dropping the widened
	// columns is what a pre-v28 database looks like.
	if _, err := s1.db.ExecContext(ctx, `ALTER TABLE prs RENAME TO tracked_prs`); err != nil {
		t.Fatalf("rewind table rename: %v", err)
	}
	for _, idx := range []string{"idx_prs_tenant_seen", "idx_prs_tenant_triggered"} {
		if _, err := s1.db.ExecContext(ctx, `ALTER INDEX `+idx+` RENAME TO `+renamedBack[idx]); err != nil {
			t.Fatalf("rewind index %s: %v", idx, err)
		}
	}
	for _, col := range v28Columns {
		if _, err := s1.db.ExecContext(ctx, `ALTER TABLE tracked_prs DROP COLUMN `+col); err != nil {
			t.Fatalf("rewind column %s: %v", col, err)
		}
	}
	if _, err := s1.db.ExecContext(ctx, `DELETE FROM schema_migrations WHERE version >= 28`); err != nil {
		t.Fatalf("rewind schema_migrations: %v", err)
	}
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(ctx, dsnWithSchema(base, schema))
	if err != nil {
		t.Fatalf("re-open (v28 migration): %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })

	// The row survived the rename with every BOOP-272 column
	// intact.
	got, err := s2.GetPR(ctx, "acme", "acme", "boop", 7)
	if err != nil {
		t.Fatalf("get pr after rename: %v", err)
	}
	if got.HeadSHA != seeded.HeadSHA || got.Title != seeded.Title || got.AuthorLogin != "alice" {
		t.Errorf("row changed across the rename: %+v", got)
	}
	if got.State != PRStateOpen {
		t.Errorf("state = %q, want %q", got.State, PRStateOpen)
	}

	// The old name is gone: a stale query against tracked_prs
	// must fail rather than silently resolve to something else.
	if _, err := s2.db.ExecContext(ctx, `SELECT 1 FROM tracked_prs LIMIT 1`); err == nil {
		t.Error("tracked_prs is still queryable; the rename did not take")
	}

	for _, col := range v28Columns {
		has, err := hasColumn(ctx, s2.db, "prs", col)
		if err != nil {
			t.Fatalf("hasColumn prs.%s: %v", col, err)
		}
		if !has {
			t.Errorf("column prs.%s missing after v28", col)
		}
	}

	// The widened columns are nullable with no default, so an
	// un-fetched PR reads NULL rather than a fabricated zero.
	for _, col := range []string{"additions", "deletions", "draft"} {
		var isNull bool
		if err := s2.db.QueryRowContext(ctx,
			`SELECT `+col+` IS NULL FROM prs WHERE tenant_id = 'acme' AND pr_number = 7`).Scan(&isNull); err != nil {
			t.Fatalf("read prs.%s: %v", col, err)
		}
		if !isNull {
			t.Errorf("prs.%s is not NULL on an un-fetched PR", col)
		}
	}

	// The indexes follow the table name, so the schema does not
	// carry an idx_tracked_prs_* describing a table that no
	// longer exists.
	for _, idx := range []string{"idx_prs_tenant_seen", "idx_prs_tenant_triggered"} {
		has, err := indexExists(ctx, s2.db, idx)
		if err != nil {
			t.Fatalf("indexExists %s: %v", idx, err)
		}
		if !has {
			t.Errorf("index %s missing after the rename", idx)
		}
	}
	for _, idx := range []string{"idx_tracked_prs_tenant_seen", "idx_tracked_prs_tenant_triggered"} {
		has, err := indexExists(ctx, s2.db, idx)
		if err != nil {
			t.Fatalf("indexExists %s: %v", idx, err)
		}
		if has {
			t.Errorf("index %s still present; the rename did not take", idx)
		}
	}
}

// renamedBack maps each renamed index to the name the rewind
// test puts it back under, so the test does not hardcode the
// reverse mapping in a way that could drift from migrateV28.
var renamedBack = map[string]string{
	"idx_prs_tenant_seen":      "idx_tracked_prs_tenant_seen",
	"idx_prs_tenant_triggered": "idx_tracked_prs_tenant_triggered",
}

// TestV28_IdempotentOnReopen: re-opening an already-migrated
// schema must not re-run the rename. applyBlock's version guard
// is what makes this true; the assertion is that a second Open
// succeeds and the table is still `prs`.
func TestV28_IdempotentOnReopen(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, err := s.UpsertTenant(ctx, Tenant{
		ID: "acme", DisplayName: "acme", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := s.UpsertPR(ctx, PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 9, State: PRStateOpen,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	if err := applyMigrations(s.db); err != nil {
		t.Fatalf("re-apply migrations: %v", err)
	}
	has, err := hasTable(ctx, s.db, "prs")
	if err != nil {
		t.Fatalf("hasTable prs: %v", err)
	}
	if !has {
		t.Error("prs missing after re-applying migrations")
	}
	if _, err := s.GetPR(ctx, "acme", "acme", "boop", 9); err != nil {
		t.Errorf("get pr after re-apply: %v", err)
	}
}
