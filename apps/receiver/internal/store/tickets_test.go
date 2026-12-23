package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func seedTicketTenant(t *testing.T, s *Store, id string) {
	t.Helper()
	if _, err := s.UpsertTenant(context.Background(), Tenant{
		ID:          id,
		DisplayName: id,
		Plan:        PlanSolo,
	}); err != nil {
		t.Fatalf("seed tenant %s: %v", id, err)
	}
}

func TestTicketsUpsertAndRedeliveryIdempotency(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTicketTenant(t, s, "acme")
	seedTicketTenant(t, s, "beta")

	t0 := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC).Truncate(time.Microsecond)
	t1 := t0.Add(5 * time.Minute)

	num := 42
	first, err := s.UpsertTicket(ctx, UpsertTicketParams{
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#42",
		State:      TicketStateNotRun,
		Title:      "Billing invoice mismatch",
		Body:       "Initial body text",
		URL:        "https://github.com/acme/boop/issues/42",
		Owner:      "acme",
		Repo:       "boop",
		Number:     &num,
		CreatedAt:  t0,
		UpdatedAt:  t0,
	})
	if err != nil {
		t.Fatalf("UpsertTicket first: %v", err)
	}
	if first.ID == "" {
		t.Fatal("expected generated ticket ID")
	}
	wantDigest1 := ComputeTicketBodyDigest("Initial body text")
	if first.BodyDigest != wantDigest1 {
		t.Errorf("body_digest = %q, want %q", first.BodyDigest, wantDigest1)
	}
	if first.GoalID != nil || first.ThemeID != nil {
		t.Errorf("expected nil goal_id/theme_id, got %v/%v", first.GoalID, first.ThemeID)
	}

	// Adopt the ticket, then simulate a webhook redelivery with updated body.
	themeID := "theme-billing"
	adopted, _, err := s.AdoptTicket(ctx, "acme", first.ID, "goal-1", &themeID, "github:42")
	if err != nil {
		t.Fatalf("AdoptTicket: %v", err)
	}
	if adopted.GoalID == nil || *adopted.GoalID != "goal-1" {
		t.Fatalf("adopted goal_id = %v, want goal-1", adopted.GoalID)
	}

	updated, err := s.UpsertTicket(ctx, UpsertTicketParams{
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#42",
		State:      TicketStateNotRun,
		Title:      "Billing invoice mismatch (edited)",
		Body:       "Updated body text",
		Owner:      "acme",
		Repo:       "boop",
		Number:     &num,
		CreatedAt:  t1,
		UpdatedAt:  t1,
	})
	if err != nil {
		t.Fatalf("UpsertTicket redelivery: %v", err)
	}
	if updated.ID != first.ID {
		t.Errorf("redelivery created new id %q, want %q", updated.ID, first.ID)
	}
	if !updated.CreatedAt.Equal(first.CreatedAt) {
		t.Errorf("created_at changed on redelivery: got %v, want %v", updated.CreatedAt, first.CreatedAt)
	}
	if !updated.UpdatedAt.After(first.UpdatedAt) {
		t.Errorf("updated_at did not advance on redelivery: got %v, prior %v", updated.UpdatedAt, first.UpdatedAt)
	}
	if updated.Title != "Billing invoice mismatch (edited)" {
		t.Errorf("title = %q, want updated title", updated.Title)
	}
	wantDigest2 := ComputeTicketBodyDigest("Updated body text")
	if updated.BodyDigest != wantDigest2 {
		t.Errorf("body_digest = %q, want %q", updated.BodyDigest, wantDigest2)
	}
	if updated.URL != "https://github.com/acme/boop/issues/42" {
		t.Errorf("url = %q, want preserved url", updated.URL)
	}
	if updated.GoalID == nil || *updated.GoalID != "goal-1" {
		t.Errorf("redelivery cleared goal_id: got %v, want goal-1", updated.GoalID)
	}
	if updated.ThemeID == nil || *updated.ThemeID != "theme-billing" {
		t.Errorf("redelivery cleared theme_id: got %v, want theme-billing", updated.ThemeID)
	}

	// Same external_id in another tenant is a distinct row.
	other, err := s.UpsertTicket(ctx, UpsertTicketParams{
		TenantID:   "beta",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#42",
		State:      TicketStateNew,
		Title:      "Beta copy",
		Body:       "Beta body",
	})
	if err != nil {
		t.Fatalf("UpsertTicket beta: %v", err)
	}
	if other.ID == first.ID {
		t.Errorf("expected distinct ticket id for tenant beta")
	}

	// Confirm only 1 ticket exists for acme.
	list, _, err := s.ListTickets(ctx, "acme", TicketFilter{}, "", 50)
	if err != nil {
		t.Fatalf("ListTickets acme: %v", err)
	}
	if len(list) != 1 {
		t.Fatalf("acme ticket count = %d, want 1", len(list))
	}
}

func TestTicketsUpsertPreservesAdvancedStateAndHandlesCloseReopen(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTicketTenant(t, s, "acme")

	tk, err := s.UpsertTicket(ctx, UpsertTicketParams{
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#77",
		State:      TicketStateNotRun,
		Title:      "Initial title",
		Body:       "Initial body",
	})
	if err != nil {
		t.Fatalf("initial upsert: %v", err)
	}

	// Advance state to triaged (simulating downstream triage workflow).
	if _, err := s.db.ExecContext(ctx, `UPDATE tickets SET state = $1 WHERE id = $2`, string(TicketStateTriaged), tk.ID); err != nil {
		t.Fatalf("advance state to triaged: %v", err)
	}

	// Edit / redelivery arriving with intake state must NOT regress triaged -> not_run.
	afterEdit, err := s.UpsertTicket(ctx, UpsertTicketParams{
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#77",
		State:      TicketStateNotRun,
		Title:      "Edited title",
		Body:       "Edited body",
	})
	if err != nil {
		t.Fatalf("edit upsert: %v", err)
	}
	if afterEdit.State != TicketStateTriaged {
		t.Errorf("state regressed on edit: got %q, want %q", afterEdit.State, TicketStateTriaged)
	}
	if afterEdit.Title != "Edited title" {
		t.Errorf("title = %q, want Edited title", afterEdit.Title)
	}

	// Explicit closed event transitions the ticket to closed.
	afterClose, err := s.UpsertTicket(ctx, UpsertTicketParams{
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#77",
		State:      TicketStateClosed,
		Title:      "Edited title",
		Body:       "Edited body",
	})
	if err != nil {
		t.Fatalf("close upsert: %v", err)
	}
	if afterClose.State != TicketStateClosed {
		t.Errorf("state after close = %q, want %q", afterClose.State, TicketStateClosed)
	}

	// Reopening a closed ticket transitions back to the intake default.
	afterReopen, err := s.UpsertTicket(ctx, UpsertTicketParams{
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#77",
		State:      TicketStateNotRun,
		Title:      "Edited title",
		Body:       "Edited body",
	})
	if err != nil {
		t.Fatalf("reopen upsert: %v", err)
	}
	if afterReopen.State != TicketStateNotRun {
		t.Errorf("state after reopen = %q, want %q", afterReopen.State, TicketStateNotRun)
	}
}

func TestTicketsValidationAndCheckConstraints(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTicketTenant(t, s, "acme")

	badCases := []struct {
		name string
		in   UpsertTicketParams
	}{
		{
			name: "empty tenant",
			in:   UpsertTicketParams{Source: TicketSourceAuthored, ExternalID: "a-1", State: TicketStateNew, Title: "T"},
		},
		{
			name: "invalid source",
			in:   UpsertTicketParams{TenantID: "acme", Source: "jira", ExternalID: "a-1", State: TicketStateNew, Title: "T"},
		},
		{
			name: "empty external_id",
			in:   UpsertTicketParams{TenantID: "acme", Source: TicketSourceAuthored, State: TicketStateNew, Title: "T"},
		},
		{
			name: "invalid state",
			in:   UpsertTicketParams{TenantID: "acme", Source: TicketSourceAuthored, ExternalID: "a-1", State: "bogus", Title: "T"},
		},
		{
			name: "empty title",
			in:   UpsertTicketParams{TenantID: "acme", Source: TicketSourceAuthored, ExternalID: "a-1", State: TicketStateNew, Title: "   "},
		},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := s.UpsertTicket(ctx, tc.in); !errors.Is(err, ErrInvalidTicket) {
				t.Errorf("UpsertTicket(%s) err = %v, want ErrInvalidTicket", tc.name, err)
			}
		})
	}

	// Verify Postgres CHECK constraints reject bad source/state directly.
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tickets (id, tenant_id, source, external_id, state, title, body, body_digest)
		VALUES ('t-bad-src', 'acme', 'jira', 'J-1', 'new', 'Bad source', '', '00')
	`); err == nil {
		t.Error("expected CHECK constraint failure for invalid source")
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO tickets (id, tenant_id, source, external_id, state, title, body, body_digest)
		VALUES ('t-bad-state', 'acme', 'authored', 'A-1', 'unknown', 'Bad state', '', '00')
	`); err == nil {
		t.Error("expected CHECK constraint failure for invalid state")
	}
}

func TestTicketsListFiltersAndPagination(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTicketTenant(t, s, "acme")

	base := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC).Truncate(time.Microsecond)
	goalA := "goal-alpha"
	goalB := "goal-beta"

	seeds := []UpsertTicketParams{
		{
			ID: "t-1", TenantID: "acme", Source: TicketSourceGitHubIssue, ExternalID: "acme/r#1",
			State: TicketStateNotRun, Title: "Unadopted 1", Body: "b1",
			CreatedAt: base, UpdatedAt: base,
		},
		{
			ID: "t-2", TenantID: "acme", Source: TicketSourceLinearIssue, ExternalID: "LIN-2",
			State: TicketStateTriaged, Title: "Adopted A", Body: "b2",
			CreatedAt: base.Add(time.Minute), UpdatedAt: base.Add(time.Minute),
		},
		{
			ID: "t-3", TenantID: "acme", Source: TicketSourceAuthored, ExternalID: "auth-3",
			State: TicketStateInReview, Title: "Adopted B", Body: "b3",
			CreatedAt: base.Add(2 * time.Minute), UpdatedAt: base.Add(2 * time.Minute),
		},
		{
			ID: "t-4", TenantID: "acme", Source: TicketSourceGitHubIssue, ExternalID: "acme/r#4",
			State: TicketStateNotRun, Title: "Unadopted 4", Body: "b4",
			CreatedAt: base.Add(3 * time.Minute), UpdatedAt: base.Add(3 * time.Minute),
		},
	}
	for _, tk := range seeds {
		if _, err := s.UpsertTicket(ctx, tk); err != nil {
			t.Fatalf("seed %s: %v", tk.ID, err)
		}
	}
	// Adopt t-2 and t-3 through AdoptTicket so every adoption is audited.
	if _, _, err := s.AdoptTicket(ctx, "acme", "t-2", goalA, nil, "github:1"); err != nil {
		t.Fatalf("adopt t-2: %v", err)
	}
	if _, _, err := s.AdoptTicket(ctx, "acme", "t-3", goalB, nil, "github:1"); err != nil {
		t.Fatalf("adopt t-3: %v", err)
	}
	// Restore deterministic updated_at timestamps for pagination order assertions.
	for i, id := range []string{"t-1", "t-2", "t-3", "t-4"} {
		if _, err := s.db.ExecContext(ctx, `UPDATE tickets SET updated_at = $1 WHERE id = $2`, base.Add(time.Duration(i)*time.Minute), id); err != nil {
			t.Fatalf("stamp updated_at %s: %v", id, err)
		}
	}

	// "Not adopted" filter (adopted=false).
	fFalse := false
	unadopted, _, err := s.ListTickets(ctx, "acme", TicketFilter{Adopted: &fFalse}, "", 50)
	if err != nil {
		t.Fatalf("ListTickets unadopted: %v", err)
	}
	if len(unadopted) != 2 || unadopted[0].ID != "t-4" || unadopted[1].ID != "t-1" {
		t.Fatalf("unadopted = %+v, want [t-4, t-1]", unadopted)
	}

	// Adopted filter (adopted=true).
	fTrue := true
	adopted, _, err := s.ListTickets(ctx, "acme", TicketFilter{Adopted: &fTrue}, "", 50)
	if err != nil {
		t.Fatalf("ListTickets adopted: %v", err)
	}
	if len(adopted) != 2 || adopted[0].ID != "t-3" || adopted[1].ID != "t-2" {
		t.Fatalf("adopted = %+v, want [t-3, t-2]", adopted)
	}

	// State, source, and goal_id filters.
	byState, _, err := s.ListTickets(ctx, "acme", TicketFilter{State: TicketStateTriaged}, "", 50)
	if err != nil || len(byState) != 1 || byState[0].ID != "t-2" {
		t.Fatalf("byState = (%+v, %v), want [t-2]", byState, err)
	}
	bySource, _, err := s.ListTickets(ctx, "acme", TicketFilter{Source: TicketSourceAuthored}, "", 50)
	if err != nil || len(bySource) != 1 || bySource[0].ID != "t-3" {
		t.Fatalf("bySource = (%+v, %v), want [t-3]", bySource, err)
	}
	byGoal, _, err := s.ListTickets(ctx, "acme", TicketFilter{GoalID: goalA}, "", 50)
	if err != nil || len(byGoal) != 1 || byGoal[0].ID != "t-2" {
		t.Fatalf("byGoal = (%+v, %v), want [t-2]", byGoal, err)
	}

	// Keyset pagination with limit=2 across all 4 rows.
	page1, cursor1, err := s.ListTickets(ctx, "acme", TicketFilter{}, "", 2)
	if err != nil {
		t.Fatalf("page1: %v", err)
	}
	if len(page1) != 2 || page1[0].ID != "t-4" || page1[1].ID != "t-3" || cursor1 == "" {
		t.Fatalf("page1 = (%+v, cursor=%q), want [t-4, t-3] + cursor", page1, cursor1)
	}
	page2, cursor2, err := s.ListTickets(ctx, "acme", TicketFilter{}, cursor1, 2)
	if err != nil {
		t.Fatalf("page2: %v", err)
	}
	if len(page2) != 2 || page2[0].ID != "t-2" || page2[1].ID != "t-1" || cursor2 != "" {
		t.Fatalf("page2 = (%+v, cursor=%q), want [t-2, t-1] + empty cursor", page2, cursor2)
	}

	// Malformed cursor returns ErrInvalidTicket.
	if _, _, err := s.ListTickets(ctx, "acme", TicketFilter{}, "not-a-valid-cursor", 10); !errors.Is(err, ErrInvalidTicket) {
		t.Errorf("malformed cursor err = %v, want ErrInvalidTicket", err)
	}
}

func TestTicketsAdoptAndAppendOnlyHistory(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTicketTenant(t, s, "acme")
	seedTicketTenant(t, s, "beta")

	tk, err := s.UpsertTicket(ctx, UpsertTicketParams{
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#99",
		State:      TicketStateNotRun,
		Title:      "Adopt me",
		Body:       "Details",
	})
	if err != nil {
		t.Fatalf("UpsertTicket: %v", err)
	}

	// Cross-tenant adopt returns ErrTicketNotFound.
	if _, _, err := s.AdoptTicket(ctx, "beta", tk.ID, "goal-1", nil, "github:1"); !errors.Is(err, ErrTicketNotFound) {
		t.Errorf("cross-tenant adopt err = %v, want ErrTicketNotFound", err)
	}
	// Missing goal_id / adopted_by returns ErrInvalidTicket.
	if _, _, err := s.AdoptTicket(ctx, "acme", tk.ID, "  ", nil, "github:1"); !errors.Is(err, ErrInvalidTicket) {
		t.Errorf("empty goal_id err = %v, want ErrInvalidTicket", err)
	}
	if _, _, err := s.AdoptTicket(ctx, "acme", tk.ID, "goal-1", nil, ""); !errors.Is(err, ErrInvalidTicket) {
		t.Errorf("empty adopted_by err = %v, want ErrInvalidTicket", err)
	}

	theme1 := "theme-auth"
	t1, a1, err := s.AdoptTicket(ctx, "acme", tk.ID, "goal-1", &theme1, "github:100")
	if err != nil {
		t.Fatalf("first AdoptTicket: %v", err)
	}
	if t1.GoalID == nil || *t1.GoalID != "goal-1" || t1.ThemeID == nil || *t1.ThemeID != "theme-auth" {
		t.Errorf("first adopted ticket = (%v, %v), want (goal-1, theme-auth)", t1.GoalID, t1.ThemeID)
	}
	if a1.GoalID != "goal-1" || a1.AdoptedBy != "github:100" || a1.ThemeID == nil || *a1.ThemeID != "theme-auth" {
		t.Errorf("first adoption row = %+v", a1)
	}

	// Re-adopt onto a second goal without changing theme; history must append.
	t2, a2, err := s.AdoptTicket(ctx, "acme", tk.ID, "goal-2", nil, "github:200")
	if err != nil {
		t.Fatalf("second AdoptTicket: %v", err)
	}
	if t2.GoalID == nil || *t2.GoalID != "goal-2" {
		t.Errorf("second adopted ticket goal_id = %v, want goal-2", t2.GoalID)
	}
	if t2.ThemeID == nil || *t2.ThemeID != "theme-auth" {
		t.Errorf("second adopt should preserve theme_id when nil, got %v", t2.ThemeID)
	}
	if a2.ID == a1.ID {
		t.Error("expected distinct adoption id on second adopt")
	}

	history, err := s.ListTicketAdoptions(ctx, "acme", tk.ID)
	if err != nil {
		t.Fatalf("ListTicketAdoptions: %v", err)
	}
	if len(history) != 2 {
		t.Fatalf("adoption history len = %d, want 2", len(history))
	}
	if history[0].GoalID != "goal-2" || history[1].GoalID != "goal-1" {
		t.Errorf("adoption history order = [%s, %s], want [goal-2, goal-1]", history[0].GoalID, history[1].GoalID)
	}
}

func TestTicketsDeleteTenantCascades(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedTicketTenant(t, s, "acme")

	tk, err := s.UpsertTicket(ctx, UpsertTicketParams{
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#500",
		State:      TicketStateNotRun,
		Title:      "Cascade check",
		Body:       "body",
	})
	if err != nil {
		t.Fatalf("UpsertTicket: %v", err)
	}
	if _, _, err := s.AdoptTicket(ctx, "acme", tk.ID, "goal-1", nil, "github:1"); err != nil {
		t.Fatalf("AdoptTicket: %v", err)
	}

	if _, err := s.db.ExecContext(ctx, `DELETE FROM tenants WHERE id = $1`, "acme"); err != nil {
		t.Fatalf("DELETE FROM tenants: %v", err)
	}

	if _, err := s.GetTicket(ctx, "acme", tk.ID); !errors.Is(err, ErrTicketNotFound) {
		t.Errorf("GetTicket after tenant delete = %v, want ErrTicketNotFound", err)
	}
	var ticketCount, adoptionCount int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM tickets WHERE tenant_id = $1`, "acme").Scan(&ticketCount); err != nil {
		t.Fatalf("count tickets: %v", err)
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM ticket_adoptions WHERE tenant_id = $1`, "acme").Scan(&adoptionCount); err != nil {
		t.Fatalf("count ticket_adoptions: %v", err)
	}
	if ticketCount != 0 || adoptionCount != 0 {
		t.Errorf("after tenant delete: tickets=%d, ticket_adoptions=%d, want 0/0", ticketCount, adoptionCount)
	}
}
