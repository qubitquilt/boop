package store

// BOOP-341: the v34 migration normalizes tenant_config.custom_skills
// to the v2 custom-lens entry shape.
//
// The exit criterion is the upgrade path, not the fresh database: a
// fresh Open creates the column empty and migrateV34 is a no-op on
// it, which proves nothing about a deployment that already holds
// rows the tightened validator would reject. So the test seeds a
// pre-v34 document — prompt-less entries, a dead skill_set key, an
// unknown key, duplicate and whitespace-variant names — rewinds
// schema_migrations past v34, re-opens, and asserts exactly what
// survived.
//
// The property that matters is not "the JSON looks tidy". It is that
// every surviving entry passes the v2 validator, because a document
// that fails validation 422s on the next PATCH and locks the tenant
// out of editing the field at all (a PATCH replaces the whole array).

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"
)

func TestV34_NormalizesCustomSkills(t *testing.T) {
	base := os.Getenv(EnvTestDatabaseURL)
	if base == "" {
		t.Fatalf("%s is required", EnvTestDatabaseURL)
	}
	ctx := context.Background()
	schema := testSchemaName(t)
	admin, err := OpenAdmin(ctx, base)
	if err != nil {
		t.Fatalf("admin open: %v", err)
	}
	defer admin.Close()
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
	// A second tenant with nothing to normalize, so the migration is
	// proven to leave a clean row alone.
	if _, err := s1.UpsertTenant(ctx, Tenant{
		ID: "globex", DisplayName: "globex", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed second tenant: %v", err)
	}

	// A pre-v34 document. Written with raw SQL because the current
	// validator is exactly what this migration exists to make pass.
	legacy := `[
		{"name":"keeper","prompt":"check the hot path"},
		{"name":"no-prompt"},
		{"name":"blank-prompt","prompt":"   "},
		{"prompt":"no name at all"},
		{"name":"skill-set-lens","prompt":"p","skill_set":["code-quality"]},
		{"name":"unknown-key-lens","prompt":"p","path":"./x"},
		{"name":"dup","prompt":"first"},
		{"name":"dup","prompt":"second"},
		{"name":" dup ","prompt":"third"},
		{"name":"  spaced  ","prompt":"p"}
	]`
	if _, err := s1.db.ExecContext(ctx,
		`INSERT INTO tenant_config (tenant_id, custom_skills) VALUES ('acme', $1::jsonb), ('globex', '[]'::jsonb)`,
		legacy,
	); err != nil {
		t.Fatalf("seed legacy document: %v", err)
	}
	// A row whose document is not an array must not break the
	// UPDATE — the WHERE clause skips it and leaves it as-is.
	if _, err := s1.UpsertTenant(ctx, Tenant{
		ID: "inert", DisplayName: "inert", Plan: PlanSolo, StorageQuotaGB: 10,
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed inert tenant: %v", err)
	}
	if _, err := s1.db.ExecContext(ctx,
		`INSERT INTO tenant_config (tenant_id, custom_skills) VALUES ('inert', '{}'::jsonb)`,
	); err != nil {
		t.Fatalf("seed non-array document: %v", err)
	}

	// Rewind to pre-v34 and let the next Open run the migration.
	if _, err := s1.db.ExecContext(ctx, `DELETE FROM schema_migrations WHERE version >= 34`); err != nil {
		t.Fatalf("rewind schema_migrations: %v", err)
	}
	if err := s1.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(ctx, dsnWithSchema(base, schema))
	if err != nil {
		t.Fatalf("re-open (v34 migration): %v", err)
	}
	t.Cleanup(func() { _ = s2.Close() })

	cfg, err := s2.GetTenantConfig(ctx, "acme")
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	var got []map[string]json.RawMessage
	if err := json.Unmarshal(cfg.CustomSkills, &got); err != nil {
		t.Fatalf("unmarshal result: %v (%s)", err, cfg.CustomSkills)
	}

	// The prompt-less entries are gone: they were never dispatched.
	// dup collapsed last-wins, matching parseCustomSkillsDoc, and
	// " dup " folded into "dup". The name was trimmed on the way out.
	want := []struct{ name, prompt string }{
		{"keeper", "check the hot path"},
		{"skill-set-lens", "p"},
		{"unknown-key-lens", "p"},
		{"dup", "third"},
		{"spaced", "p"},
	}
	if len(got) != len(want) {
		t.Fatalf("normalized to %d entries, want %d: %s", len(got), len(want), cfg.CustomSkills)
	}
	for i, w := range want {
		var name, prompt string
		if err := json.Unmarshal(got[i]["name"], &name); err != nil {
			t.Fatalf("entry %d name: %v", i, err)
		}
		if err := json.Unmarshal(got[i]["prompt"], &prompt); err != nil {
			t.Fatalf("entry %d prompt: %v", i, err)
		}
		if name != w.name || prompt != w.prompt {
			t.Errorf("entry %d = (%q, %q), want (%q, %q)", i, name, prompt, w.name, w.prompt)
		}
		// Every entry is exactly {name, prompt}. skill_set and the
		// unknown `path` key are stripped, so the strict v2
		// validator's unknown-key gate passes.
		if len(got[i]) != 2 {
			t.Errorf("entry %d has %d keys, want 2: %s", i, len(got[i]), cfg.CustomSkills)
		}
		for k := range got[i] {
			if k != "name" && k != "prompt" {
				t.Errorf("entry %d kept unexpected key %q", i, k)
			}
		}
	}

	// The clean row is untouched, not blanked.
	clean, err := s2.GetTenantConfig(ctx, "globex")
	if err != nil {
		t.Fatalf("read back globex: %v", err)
	}
	if string(clean.CustomSkills) != "[]" {
		t.Errorf("globex custom_skills = %s, want []", clean.CustomSkills)
	}

	// A non-array document is left alone rather than coerced.
	inert, err := s2.GetTenantConfig(ctx, "inert")
	if err != nil {
		t.Fatalf("read back inert: %v", err)
	}
	if string(inert.CustomSkills) != "{}" {
		t.Errorf("inert custom_skills = %s, want {}", inert.CustomSkills)
	}

	// The load-bearing property: the normalized document passes the
	// v2 validator, so the tenant can still PATCH the field.
	if _, err := s2.PatchTenantConfigField(ctx, "acme",
		TenantConfigField(FieldCustomSkills), cfg.CustomSkills, "github:1", "10.0.0.1"); err != nil {
		t.Fatalf("patch after migration must succeed: %v", err)
	}
}
