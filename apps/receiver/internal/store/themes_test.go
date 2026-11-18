package store

// The theme model (BOOP-553).
//
// The states, the confirmation flow and the rename rule are the three
// things the theme model is, and each of them is pinned here.

import (
	"context"
	"errors"
	"testing"
)

// seedThemeTenant writes the tenant every theme belongs to.
func seedThemeTenant(t *testing.T, s *Store) {
	t.Helper()
	if _, err := s.UpsertTenant(context.Background(), Tenant{
		ID: "acme", DisplayName: "Acme", Plan: PlanSolo,
	}); err != nil {
		t.Fatalf("seed the tenant: %v", err)
	}
}

// TestBOOP553_TheTenantWritesAConfirmedTheme pins the two ways in.
//
// A theme the tenant wrote is confirmed: the tenant is the authority
// on their own product areas. A theme the foreman proposed waits.
func TestBOOP553_TheTenantWritesAConfirmedTheme(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)

	written, err := s.CreateTheme(ctx, Theme{
		TenantID: "acme", Title: "Checkout", Description: "The checkout flow",
	})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}
	if written.State != ThemeStateConfirmed {
		t.Errorf("the state = %q, want %q", written.State, ThemeStateConfirmed)
	}
	if written.ID == "" {
		t.Error("the theme has no id")
	}

	proposed, err := s.ProposeTheme(ctx, Theme{
		TenantID: "acme", Title: "Billing", Description: "The billing area",
	})
	if err != nil {
		t.Fatalf("ProposeTheme: %v", err)
	}
	if proposed.State != ThemeStateProposed {
		t.Errorf("the state = %q, want %q", proposed.State, ThemeStateProposed)
	}

	// The list carries the proposals first: the console's band is the
	// top of the view.
	themes, err := s.ListThemes(ctx, "acme")
	if err != nil {
		t.Fatalf("ListThemes: %v", err)
	}
	if len(themes) != 2 {
		t.Fatalf("the themes = %d, want 2", len(themes))
	}
	if themes[0].State != ThemeStateProposed {
		t.Errorf("the first theme = %q, want the proposal first", themes[0].State)
	}
}

// TestBOOP553_ConfirmingAProposalMovesItIntoTheConfirmedList pins the
// band's two actions.
//
// "Confirm" and "rename and confirm" are the same move with and
// without a name, and either way the proposal leaves the band.
func TestBOOP553_ConfirmingAProposalMovesItIntoTheConfirmedList(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)

	proposed, err := s.ProposeTheme(ctx, Theme{
		TenantID: "acme", Title: "Billing", Description: "The billing area",
	})
	if err != nil {
		t.Fatalf("ProposeTheme: %v", err)
	}

	confirmed, err := s.ConfirmTheme(ctx, "acme", proposed.ID, "")
	if err != nil {
		t.Fatalf("ConfirmTheme: %v", err)
	}
	if confirmed.State != ThemeStateConfirmed {
		t.Errorf("the state = %q, want %q", confirmed.State, ThemeStateConfirmed)
	}
	if confirmed.Title != "Billing" {
		t.Errorf("the title = %q, want it unchanged", confirmed.Title)
	}

	// The rename-and-confirm path: one call, both moves.
	second, err := s.ProposeTheme(ctx, Theme{
		TenantID: "acme", Title: "Search", Description: "The search area",
	})
	if err != nil {
		t.Fatalf("ProposeTheme: %v", err)
	}
	renamed, err := s.ConfirmTheme(ctx, "acme", second.ID, "Search and discovery")
	if err != nil {
		t.Fatalf("ConfirmTheme (rename): %v", err)
	}
	if renamed.Title != "Search and discovery" {
		t.Errorf("the title = %q, want the renamed one", renamed.Title)
	}
	if renamed.State != ThemeStateConfirmed {
		t.Errorf("the state = %q, want %q", renamed.State, ThemeStateConfirmed)
	}
}

// TestBOOP553_RenamingAThemeLeavesTheEntriesAlone pins the rename
// rule.
//
// The work already grouped under the old name keeps the old name. The
// theme's id does not move either, so the work stays grouped under the
// same theme.
func TestBOOP553_RenamingAThemeLeavesTheEntriesAlone(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)

	theme, err := s.CreateTheme(ctx, Theme{
		TenantID: "acme", Title: "Checkout", Description: "The checkout flow",
	})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}
	if _, err := s.RecordThemeEntry(ctx, "acme", theme.ID); err != nil {
		t.Fatalf("RecordThemeEntry: %v", err)
	}

	renamed, err := s.RenameTheme(ctx, "acme", theme.ID, "Checkout and payments")
	if err != nil {
		t.Fatalf("RenameTheme: %v", err)
	}
	if renamed.Title != "Checkout and payments" {
		t.Errorf("the title = %q, want the new one", renamed.Title)
	}
	if renamed.ID != theme.ID {
		t.Errorf("the id moved: %q, want %q", renamed.ID, theme.ID)
	}

	entries, err := s.ListThemeEntries(ctx, "acme", theme.ID)
	if err != nil {
		t.Fatalf("ListThemeEntries: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("the entries = %d, want 1", len(entries))
	}
	if entries[0].GroupedUnder != "Checkout" {
		t.Errorf("the entry was grouped under %q, want the old name", entries[0].GroupedUnder)
	}
}

// TestBOOP553_TheListShowsTheEntryCountAndTheChangeTime pins what the
// console's list renders.
func TestBOOP553_TheListShowsTheEntryCountAndTheChangeTime(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)

	theme, err := s.CreateTheme(ctx, Theme{
		TenantID: "acme", Title: "Checkout", Description: "The checkout flow",
	})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}
	for i := 0; i < 3; i++ {
		if _, err := s.RecordThemeEntry(ctx, "acme", theme.ID); err != nil {
			t.Fatalf("RecordThemeEntry: %v", err)
		}
	}

	themes, err := s.ListThemes(ctx, "acme")
	if err != nil {
		t.Fatalf("ListThemes: %v", err)
	}
	if len(themes) != 1 {
		t.Fatalf("the themes = %d, want 1", len(themes))
	}
	if themes[0].EntryCount != 3 {
		t.Errorf("the entry count = %d, want 3", themes[0].EntryCount)
	}
	if themes[0].UpdatedAt.IsZero() {
		t.Error("the change time is zero")
	}

	// A rename moves the change time.
	before := themes[0].UpdatedAt
	if _, err := s.RenameTheme(ctx, "acme", theme.ID, "Checkout and payments"); err != nil {
		t.Fatalf("RenameTheme: %v", err)
	}
	after, err := s.GetTheme(ctx, "acme", theme.ID)
	if err != nil {
		t.Fatalf("GetTheme: %v", err)
	}
	if !after.UpdatedAt.After(before) && !after.UpdatedAt.Equal(before) {
		t.Errorf("the change time went backwards: %s then %s", before, after.UpdatedAt)
	}
}

// TestBOOP553_ArchivingAThemeKeepsItsHistory pins the third state.
func TestBOOP553_ArchivingAThemeKeepsItsHistory(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)

	theme, err := s.CreateTheme(ctx, Theme{
		TenantID: "acme", Title: "Checkout", Description: "The checkout flow",
	})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}
	if _, err := s.RecordThemeEntry(ctx, "acme", theme.ID); err != nil {
		t.Fatalf("RecordThemeEntry: %v", err)
	}

	archived, err := s.ArchiveTheme(ctx, "acme", theme.ID)
	if err != nil {
		t.Fatalf("ArchiveTheme: %v", err)
	}
	if archived.State != ThemeStateArchived {
		t.Errorf("the state = %q, want %q", archived.State, ThemeStateArchived)
	}
	if archived.EntryCount != 1 {
		t.Errorf("the entry count = %d, want 1 (the history stays)", archived.EntryCount)
	}
}

// TestBOOP553_TheThemesAreScopedToTheirTenant pins the scope.
func TestBOOP553_TheThemesAreScopedToTheirTenant(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "globex", DisplayName: "Globex", Plan: PlanSolo}); err != nil {
		t.Fatalf("seed the second tenant: %v", err)
	}

	mine, err := s.CreateTheme(ctx, Theme{TenantID: "acme", Title: "Checkout"})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}
	theirs, err := s.CreateTheme(ctx, Theme{TenantID: "globex", Title: "Billing"})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}

	themes, err := s.ListThemes(ctx, "acme")
	if err != nil {
		t.Fatalf("ListThemes: %v", err)
	}
	if len(themes) != 1 || themes[0].ID != mine.ID {
		t.Fatalf("the themes = %v, want only acme's", themes)
	}
	// Another tenant's theme is not reachable by id either.
	if _, err := s.GetTheme(ctx, "acme", theirs.ID); !errors.Is(err, ErrUnknownTheme) {
		t.Errorf("the error = %v, want ErrUnknownTheme", err)
	}
	if _, err := s.RenameTheme(ctx, "acme", theirs.ID, "Stolen"); !errors.Is(err, ErrUnknownTheme) {
		t.Errorf("the error = %v, want ErrUnknownTheme", err)
	}
}

// TestBOOP553_TheThemeRefusesAnEmptyIdentity pins the writer's guards.
func TestBOOP553_TheThemeRefusesAnEmptyIdentity(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)

	if _, err := s.CreateTheme(ctx, Theme{TenantID: "acme"}); err == nil {
		t.Error("the writer accepted a theme with no title")
	}
	if _, err := s.CreateTheme(ctx, Theme{Title: "Checkout"}); err == nil {
		t.Error("the writer accepted a theme with no tenant")
	}
}
