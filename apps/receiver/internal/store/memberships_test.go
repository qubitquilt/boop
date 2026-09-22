package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

// sampleMembership builds a Membership with sensible
// defaults so each test only specifies the fields it
// cares about. The tenant must already exist (FK on
// tenant_id); the caller seeds it via UpsertTenant.
func sampleMembership(tenantID string, userID int64, login string, role Role) Membership {
	return Membership{
		TenantID:    tenantID,
		UserID:      userID,
		Role:        role,
		GitHubLogin: login,
		AvatarURL:   "https://avatars.githubusercontent.com/u/" + itoa(userID),
	}
}

// itoa is a tiny helper for assembling deterministic
// avatar URLs without dragging strconv into the test
// fixture shape. Memberships are tiny in number, so the
// conversion cost is irrelevant.
func itoa(n int64) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	neg := n < 0
	if neg {
		n = -n
	}
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

// seedTenantForMembership upserts the tenant FK target
// so membership tests do not trip the foreign_keys=ON
// pragma. The membership helper does not auto-create the
// parent — a real caller (BOOP-241 onboarding) creates
// the tenant first via a separate API call.
func seedTenantForMembership(t *testing.T, s *Store, ctx context.Context, id string) {
	t.Helper()
	if _, err := s.UpsertTenant(ctx, sampleTenant(id, id, PlanSolo)); err != nil {
		t.Fatalf("seed tenant %s: %v", id, err)
	}
}

// BOOP-211: UpsertMembership + GetMembership round-trip.
// avatar_url is nullable; an empty input lands as a NULL
// column and reads back as an empty string (the helper
// coalesces the nullable TEXT to "").
func TestUpsertMembership_RoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForMembership(t, s, ctx, "acme")

	in := sampleMembership("acme", 42, "alice", RoleAdmin)
	in.AvatarURL = ""
	got, err := s.UpsertMembership(ctx, in)
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if got.TenantID != "acme" || got.UserID != 42 {
		t.Errorf("key = (%q, %d)", got.TenantID, got.UserID)
	}
	if got.Role != RoleAdmin {
		t.Errorf("role = %q, want admin", got.Role)
	}
	if got.GitHubLogin != "alice" {
		t.Errorf("login = %q", got.GitHubLogin)
	}
	if got.AvatarURL != "" {
		t.Errorf("avatar = %q, want empty (NULL coalesced)", got.AvatarURL)
	}
	if got.CreatedAt.IsZero() {
		t.Errorf("created_at not set")
	}
	if got.LastSeenAt != nil {
		t.Errorf("last_seen_at = %v on fresh row, want nil", *got.LastSeenAt)
	}

	// Re-read via GetMembership.
	reread, err := s.GetMembership(ctx, "acme", 42)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if reread.GitHubLogin != "alice" {
		t.Errorf("reread login = %q", reread.GitHubLogin)
	}
}

// BOOP-211: UpsertMembership preserves created_at on a
// re-upsert but updates role / login / avatar. The role
// promotion path ("alice is now admin") is exactly this.
func TestUpsertMembership_PromoteRolePreservesCreatedAt(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForMembership(t, s, ctx, "acme")

	first := sampleMembership("acme", 42, "alice", RoleMember)
	created, err := s.UpsertMembership(ctx, first)
	if err != nil {
		t.Fatalf("first: %v", err)
	}
	time.Sleep(10 * time.Millisecond)

	promoted := first
	promoted.Role = RoleAdmin
	promoted.GitHubLogin = "alice-renamed"
	promoted.AvatarURL = "https://avatars.example/new"
	got, err := s.UpsertMembership(ctx, promoted)
	if err != nil {
		t.Fatalf("second: %v", err)
	}
	if got.Role != RoleAdmin {
		t.Errorf("role = %q, want admin", got.Role)
	}
	if got.GitHubLogin != "alice-renamed" {
		t.Errorf("login = %q, want alice-renamed", got.GitHubLogin)
	}
	if got.AvatarURL != "https://avatars.example/new" {
		t.Errorf("avatar = %q", got.AvatarURL)
	}
	if !got.CreatedAt.Equal(created.CreatedAt) {
		t.Errorf("created_at moved: %v -> %v", created.CreatedAt, got.CreatedAt)
	}
}

// BOOP-211: empty key fields and an invalid role are
// rejected. RoleMember and RoleAdmin are the only legal
// values; a typo (e.g. "administrator") must surface as a
// clean error rather than a SQLite CHECK failure if a
// future schema adds a CHECK constraint.
func TestUpsertMembership_RejectsInvalidInput(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForMembership(t, s, ctx, "acme")

	if _, err := s.UpsertMembership(ctx, Membership{UserID: 1, Role: RoleAdmin, GitHubLogin: "x"}); err == nil {
		t.Error("empty tenant_id accepted")
	}
	if _, err := s.UpsertMembership(ctx, Membership{TenantID: "acme", Role: RoleAdmin, GitHubLogin: "x"}); err == nil {
		t.Error("zero user_id accepted")
	}
	if _, err := s.UpsertMembership(ctx, Membership{TenantID: "acme", UserID: 1, GitHubLogin: "x"}); err == nil {
		t.Error("empty role accepted")
	}
	if _, err := s.UpsertMembership(ctx, Membership{TenantID: "acme", UserID: 1, Role: RoleAdmin}); err == nil {
		t.Error("empty login accepted")
	}
	if _, err := s.UpsertMembership(ctx, Membership{TenantID: "acme", UserID: 1, Role: "administrator", GitHubLogin: "x"}); err == nil {
		t.Error("invalid role accepted")
	}
}

// BOOP-211: GetMembership returns ErrUnknownMembership
// for a missing row. The RBAC middleware (BOOP-251)
// matches the sentinel to map to 403.
func TestGetMembership_UnknownReturnsErrUnknownMembership(t *testing.T) {
	s := newTestStore(t)
	_, err := s.GetMembership(context.Background(), "acme", 999)
	if !errors.Is(err, ErrUnknownMembership) {
		t.Errorf("err = %v, want ErrUnknownMembership", err)
	}
}

// BOOP-211: ListMemberships returns every tenant the
// user is a member of, ordered by tenant_id ascending.
// The user_id index is the hot path; this test pins the
// query shape the middleware relies on.
func TestListMemberships_OrdersByTenantID(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	for _, id := range []string{"acme", "bravo", "delta"} {
		seedTenantForMembership(t, s, ctx, id)
	}
	// user 42 is in acme + bravo; user 99 is in delta.
	for _, c := range []struct {
		tenant, login string
		uid           int64
		role          Role
	}{
		{"acme", "alice", 42, RoleAdmin},
		{"bravo", "alice", 42, RoleMember},
		{"delta", "bob", 99, RoleAdmin},
	} {
		if _, err := s.UpsertMembership(ctx, sampleMembership(c.tenant, c.uid, c.login, c.role)); err != nil {
			t.Fatalf("seed %v: %v", c, err)
		}
	}
	got, err := s.ListMemberships(ctx, 42)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("len = %d, want 2", len(got))
	}
	if got[0].TenantID != "acme" || got[1].TenantID != "bravo" {
		t.Errorf("order = [%s, %s], want [acme, bravo]", got[0].TenantID, got[1].TenantID)
	}
	if got[0].Role != RoleAdmin || got[1].Role != RoleMember {
		t.Errorf("roles = [%s, %s]", got[0].Role, got[1].Role)
	}
}

func TestListMemberships_EmptyReturnsEmpty(t *testing.T) {
	s := newTestStore(t)
	got, err := s.ListMemberships(context.Background(), 42)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if got == nil {
		t.Error("nil result, want empty slice")
	}
	if len(got) != 0 {
		t.Errorf("len = %d, want 0", len(got))
	}
}

// BOOP-211: RemoveMembership deletes the row; a missing
// row is a silent no-op (the dashboard's remove button
// can race the user leaving).
func TestRemoveMembership_DeletesAndIsIdempotent(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForMembership(t, s, ctx, "acme")
	if _, err := s.UpsertMembership(ctx, sampleMembership("acme", 42, "alice", RoleAdmin)); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := s.RemoveMembership(ctx, "acme", 42); err != nil {
		t.Fatalf("first remove: %v", err)
	}
	if _, err := s.GetMembership(ctx, "acme", 42); !errors.Is(err, ErrUnknownMembership) {
		t.Errorf("row survived: %v", err)
	}
	// Second remove is a no-op, not an error.
	if err := s.RemoveMembership(ctx, "acme", 42); err != nil {
		t.Errorf("second remove: %v", err)
	}
}

// BOOP-211: TouchMembershipLastSeen stamps the column
// and a missing row is a no-op (the auth middleware
// runs on every request and can race the OAuth callback).
func TestTouchMembershipLastSeen(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForMembership(t, s, ctx, "acme")
	if _, err := s.UpsertMembership(ctx, sampleMembership("acme", 42, "alice", RoleAdmin)); err != nil {
		t.Fatalf("seed: %v", err)
	}
	before, err := s.GetMembership(ctx, "acme", 42)
	if err != nil {
		t.Fatalf("get before: %v", err)
	}
	if before.LastSeenAt != nil {
		t.Errorf("last_seen_at = %v on fresh row", *before.LastSeenAt)
	}
	time.Sleep(10 * time.Millisecond)
	if err := s.TouchMembershipLastSeen(ctx, "acme", 42); err != nil {
		t.Fatalf("touch: %v", err)
	}
	after, err := s.GetMembership(ctx, "acme", 42)
	if err != nil {
		t.Fatalf("get after: %v", err)
	}
	if after.LastSeenAt == nil {
		t.Fatal("last_seen_at not set after touch")
	}
	if !after.LastSeenAt.After(before.CreatedAt) {
		t.Errorf("last_seen_at = %v, want after %v", after.LastSeenAt, before.CreatedAt)
	}
	if err := s.TouchMembershipLastSeen(ctx, "missing", 999); err != nil {
		t.Errorf("missing row returned err: %v", err)
	}
}

// BOOP-211: removing a tenant cascades to delete every
// membership row for that tenant. The receiver's
// "delete tenant" admin action (BOOP-275) relies on this.
func TestRemoveTenant_CascadesToMemberships(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTenantForMembership(t, s, ctx, "acme")
	if _, err := s.UpsertMembership(ctx, sampleMembership("acme", 42, "alice", RoleAdmin)); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM tenants WHERE id = $1`, "acme"); err != nil {
		t.Fatalf("delete tenant: %v", err)
	}
	if _, err := s.GetMembership(ctx, "acme", 42); !errors.Is(err, ErrUnknownMembership) {
		t.Errorf("membership survived tenant delete: %v", err)
	}
}
