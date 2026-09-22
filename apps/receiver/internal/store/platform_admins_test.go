package store

// BOOP-279: platform_admins store tests. The lookup's
// "sub OR verified email" contract and the upsert's
// added_at/added_by preservation are the load-bearing
// behaviours — the admin SSO callback depends on both.

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestPlatformAdmin_UpsertRoundTrip(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	a, err := st.UpsertPlatformAdmin(ctx, PlatformAdmin{
		OIDCSub: "sub-1", Email: "ada@example.com", DisplayName: "Ada", AddedBy: "manual",
	})
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if a.OIDCSub != "sub-1" || a.Email != "ada@example.com" || a.DisplayName != "Ada" {
		t.Fatalf("round trip = %+v", a)
	}
	if a.AddedAt.IsZero() || time.Since(a.AddedAt) > time.Minute {
		t.Fatalf("added_at = %v, want ~now", a.AddedAt)
	}
}

func TestPlatformAdmin_UpsertPreservesGrant(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	first, err := st.UpsertPlatformAdmin(ctx, PlatformAdmin{OIDCSub: "sub-1", Email: "a@x.com", AddedBy: "manual"})
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	// A later login refreshes identity fields but must not
	// re-stamp added_at / added_by.
	second := PlatformAdmin{OIDCSub: "sub-1", Email: "a-new@x.com", DisplayName: "Ada", AddedBy: "someone-else"}
	fresh, err := st.UpsertPlatformAdmin(ctx, second)
	if err != nil {
		t.Fatalf("upsert 2: %v", err)
	}
	if !fresh.AddedAt.Equal(first.AddedAt) {
		t.Fatalf("added_at changed: %v -> %v", first.AddedAt, fresh.AddedAt)
	}
	if fresh.AddedBy != "manual" {
		t.Fatalf("added_by = %q, want preserved manual", fresh.AddedBy)
	}
	if fresh.Email != "a-new@x.com" {
		t.Fatalf("email = %q, want refreshed", fresh.Email)
	}
}

func TestPlatformAdmin_UpsertEmptySubRefused(t *testing.T) {
	st := newTestStore(t)
	if _, err := st.UpsertPlatformAdmin(context.Background(), PlatformAdmin{Email: "a@x.com"}); err == nil {
		t.Fatal("empty sub accepted")
	}
}

func TestPlatformAdmin_GetBySubOrEmail(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	if _, err := st.UpsertPlatformAdmin(ctx, PlatformAdmin{OIDCSub: "sub-1", Email: "ada@x.com"}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if _, err := st.UpsertPlatformAdmin(ctx, PlatformAdmin{OIDCSub: "email:eve@x.com", Email: "eve@x.com"}); err != nil {
		t.Fatalf("seed 2: %v", err)
	}

	if _, err := st.GetPlatformAdminBySubOrEmail(ctx, "sub-1", ""); err != nil {
		t.Fatalf("by sub: %v", err)
	}
	// An unverified email is passed as "": no accidental
	// email match.
	if _, err := st.GetPlatformAdminBySubOrEmail(ctx, "sub-unknown", ""); !errors.Is(err, ErrUnknownPlatformAdmin) {
		t.Fatalf("empty email lookup err = %v, want unknown", err)
	}
	// Verified email + unknown sub adopts the sub.
	if _, err := st.GetPlatformAdminBySubOrEmail(ctx, "sub-eve", "eve@x.com"); err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if _, err := st.GetPlatformAdmin(ctx, "sub-eve"); err != nil {
		t.Fatalf("adopted sub row missing: %v", err)
	}
	// The adopted row's old key is gone.
	if _, err := st.GetPlatformAdmin(ctx, "email:eve@x.com"); !errors.Is(err, ErrUnknownPlatformAdmin) {
		t.Fatalf("old key still resolves: %v", err)
	}
	// A later sub lookup returns the same identity fields.
	admin, err := st.GetPlatformAdminBySubOrEmail(ctx, "sub-eve", "")
	if err != nil {
		t.Fatalf("post-adopt sub lookup: %v", err)
	}
	if admin.Email != "eve@x.com" {
		t.Fatalf("post-adopt email = %q", admin.Email)
	}
}

func TestPlatformAdmin_ListAndDelete(t *testing.T) {
	st := newTestStore(t)
	ctx := context.Background()
	for _, a := range []PlatformAdmin{
		{OIDCSub: "sub-b", Email: "b@x.com", AddedBy: "manual"},
		{OIDCSub: "sub-a", Email: "a@x.com", AddedBy: "manual"},
	} {
		if _, err := st.UpsertPlatformAdmin(ctx, a); err != nil {
			t.Fatalf("seed %s: %v", a.OIDCSub, err)
		}
	}
	admins, err := st.ListPlatformAdmins(ctx)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(admins) != 2 || admins[0].OIDCSub != "sub-b" || admins[1].OIDCSub != "sub-a" {
		t.Fatalf("list = %+v (insertion order), want sub-b first", admins)
	}
	if err := st.DeletePlatformAdmin(ctx, "sub-a"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if err := st.DeletePlatformAdmin(ctx, "sub-a"); !errors.Is(err, ErrUnknownPlatformAdmin) {
		t.Fatalf("double delete err = %v, want unknown", err)
	}
	if _, err := st.GetPlatformAdmin(ctx, "sub-a"); !errors.Is(err, ErrUnknownPlatformAdmin) {
		t.Fatalf("get after delete err = %v, want unknown", err)
	}
}

func TestPlatformAdmin_MigrationV16_TableExists(t *testing.T) {
	// store.Open runs applyMigrations; a fresh store at v16
	// can insert into the table.
	st := newTestStore(t)
	if _, err := st.UpsertPlatformAdmin(context.Background(), PlatformAdmin{OIDCSub: "sub-1"}); err != nil {
		t.Fatalf("fresh-store insert failed: %v", err)
	}
}

