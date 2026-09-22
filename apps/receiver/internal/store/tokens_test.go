package store

import (
	"context"
	"strings"
	"testing"
	"time"
)

// BOOP-211: MintDashboardToken returns a 64-char hex
// string (32 raw bytes → 64 hex chars). Two mints produce
// distinct values, and the raw token is never persisted
// to the store — only its SHA-256 digest is on disk.
func TestMintDashboardToken_DistinctAndCorrectShape(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForToken(t, s, ctx, "acme")

	first, err := s.MintDashboardToken(ctx, "acme", "oncall-laptop")
	if err != nil {
		t.Fatalf("first mint: %v", err)
	}
	if len(first) != 64 {
		t.Errorf("first len = %d, want 64 hex chars", len(first))
	}
	if strings.ContainsAny(first, " \t\n") {
		t.Errorf("first has whitespace: %q", first)
	}
	second, err := s.MintDashboardToken(ctx, "acme", "ci-runner")
	if err != nil {
		t.Fatalf("second mint: %v", err)
	}
	if first == second {
		t.Errorf("two mints returned the same value (crypto/rand broken)")
	}
	// The label is part of the storage row but the raw
	// token does not encode it; we rely on the digest for
	// the equality check. Two labels, two distinct rows.
	got, err := s.ListDashboardTokens(ctx, "acme")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 2 {
		t.Errorf("list len = %d, want 2", len(got))
	}
}

// BOOP-211: empty tenant_id and empty label are rejected.
// The "mint" button on the dashboard sends both; a missing
// field is a 400, not a SQL error.
func TestMintDashboardToken_RejectsEmpty(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForToken(t, s, ctx, "acme")
	if _, err := s.MintDashboardToken(ctx, "", "label"); err == nil {
		t.Error("empty tenant_id accepted")
	}
	if _, err := s.MintDashboardToken(ctx, "acme", ""); err == nil {
		t.Error("empty label accepted")
	}
}

// BOOP-211: ValidateDashboardToken accepts a fresh mint,
// rejects a wrong token, and stamps last_used_at on the
// matching row. The store never returns the raw token on
// read paths.
func TestValidateDashboardToken_AcceptsAndRejects(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForToken(t, s, ctx, "acme")

	raw, err := s.MintDashboardToken(ctx, "acme", "oncall-laptop")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	ok, err := s.ValidateDashboardToken(ctx, "acme", raw)
	if err != nil {
		t.Fatalf("validate: %v", err)
	}
	if !ok {
		t.Error("freshly minted token did not validate")
	}
	// The last_used_at column is now stamped.
	got, err := s.ListDashboardTokens(ctx, "acme")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("len = %d, want 1", len(got))
	}
	if got[0].LastUsedAt == nil {
		t.Error("last_used_at not stamped after validate")
	}

	// A wrong token is rejected, not an error.
	ok, err = s.ValidateDashboardToken(ctx, "acme", "deadbeef")
	if err != nil {
		t.Errorf("wrong token returned err: %v", err)
	}
	if ok {
		t.Error("wrong token accepted")
	}
}

// BOOP-211: ValidateDashboardToken returns false
// (without an error) for malformed input — the dashboard
// auth middleware should treat a bogus Authorization
// header as 401, not 500.
func TestValidateDashboardToken_MalformedInput(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForToken(t, s, ctx, "acme")
	if _, err := s.MintDashboardToken(ctx, "acme", "oncall-laptop"); err != nil {
		t.Fatalf("mint: %v", err)
	}
	cases := []struct {
		name, raw string
	}{
		{"empty", ""},
		{"non-hex", "not-hex"},
		{"odd length", "abc"},
	}
	for _, c := range cases {
		ok, err := s.ValidateDashboardToken(ctx, "acme", c.raw)
		if err != nil {
			t.Errorf("%s: err = %v, want nil", c.name, err)
		}
		if ok {
			t.Errorf("%s: accepted = true, want false", c.name)
		}
	}
}

// BOOP-211: RevokeDashboardToken removes the matching
// row and a subsequent Validate returns false. A
// double-revoke is a no-op (the dashboard's revoke button
// can race itself).
func TestRevokeDashboardToken(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForToken(t, s, ctx, "acme")

	raw, err := s.MintDashboardToken(ctx, "acme", "oncall-laptop")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if ok, err := s.ValidateDashboardToken(ctx, "acme", raw); err != nil || !ok {
		t.Fatalf("pre-revoke: ok=%v err=%v", ok, err)
	}
	if err := s.RevokeDashboardToken(ctx, "acme", raw); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	ok, err := s.ValidateDashboardToken(ctx, "acme", raw)
	if err != nil {
		t.Fatalf("post-revoke: %v", err)
	}
	if ok {
		t.Error("revoked token still validates")
	}
	// Double-revoke is a no-op.
	if err := s.RevokeDashboardToken(ctx, "acme", raw); err != nil {
		t.Errorf("double-revoke: %v", err)
	}
	// Revoking a malformed token is a no-op (no row).
	if err := s.RevokeDashboardToken(ctx, "acme", "not-hex"); err != nil {
		t.Errorf("malformed revoke: %v", err)
	}
	// Revoking with empty tenant/raw is rejected.
	if err := s.RevokeDashboardToken(ctx, "", ""); err == nil {
		t.Error("empty tenant_id/raw accepted")
	}
}

// BOOP-211: ListDashboardTokens returns every row for the
// tenant, newest first. The raw token value is never
// present in the returned struct (no field for it), so a
// caller cannot accidentally surface it.
func TestListDashboardTokens_OrderedNewestFirst(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForToken(t, s, ctx, "acme")

	for _, label := range []string{"first", "second", "third"} {
		if _, err := s.MintDashboardToken(ctx, "acme", label); err != nil {
			t.Fatalf("mint %s: %v", label, err)
		}
		// Mint so fast the timestamps may tie — three
		// mints inside one millisecond share a created_at,
		// and then the label ASC tiebreak orders first/
		// second/third ascending, which beats the DESC
		// order the assertion expects. Sleep a hair so
		// each mint's created_at strictly decreases.
		time.Sleep(2 * time.Millisecond)
	}
	got, err := s.ListDashboardTokens(ctx, "acme")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("len = %d, want 3", len(got))
	}
	if got[0].Label != "third" || got[2].Label != "first" {
		t.Errorf("order = [%s, %s, %s], want [third, second, first]",
			got[0].Label, got[1].Label, got[2].Label)
	}
}

// BOOP-211: tenant isolation. A token minted for one
// tenant does not validate against another tenant, even
// with the same raw value (the digest is per-row).
func TestValidateDashboardToken_TenantIsolation(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForToken(t, s, ctx, "acme")
	seedTenantForToken(t, s, ctx, "bravo")

	raw, err := s.MintDashboardToken(ctx, "acme", "oncall-laptop")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	ok, err := s.ValidateDashboardToken(ctx, "bravo", raw)
	if err != nil {
		t.Fatalf("cross-tenant validate: %v", err)
	}
	if ok {
		t.Error("acme token validated against bravo")
	}
}

// BOOP-211: removing a tenant cascades to delete every
// dashboard token for that tenant. The store must not
// hold tokens for a deleted tenant — a leak of the
// database should not leak usable credentials.
func TestRemoveTenant_CascadesToDashboardTokens(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForToken(t, s, ctx, "acme")
	if _, err := s.MintDashboardToken(ctx, "acme", "oncall-laptop"); err != nil {
		t.Fatalf("mint: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM tenants WHERE id = $1`, "acme"); err != nil {
		t.Fatalf("delete tenant: %v", err)
	}
	if _, err := s.ListDashboardTokens(ctx, "acme"); err != nil {
		t.Fatalf("list after delete: %v", err)
	}
	got, err := s.ListDashboardTokens(ctx, "acme")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 0 {
		t.Errorf("tokens survived tenant delete: %+v", got)
	}
}

// seedTenantForToken is the dashboard-token equivalent of
// seedTenantForMembership: the dashboard token table has
// a FK on tenants.id, and the test seeds the parent row
// before any token operation.
func seedTenantForToken(t *testing.T, s *Store, ctx context.Context, id string) {
	t.Helper()
	if _, err := s.UpsertTenant(ctx, sampleTenant(id, id, PlanSolo)); err != nil {
		t.Fatalf("seed tenant %s: %v", id, err)
	}
}
