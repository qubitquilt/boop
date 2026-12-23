package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func seedPlanFixture(t *testing.T, s *Store) (Goal, Theme, Theme, Theme, Ticket) {
	t.Helper()
	ctx := context.Background()
	for _, id := range []string{"acme", "beta"} {
		if _, err := s.UpsertTenant(ctx, Tenant{ID: id, DisplayName: id, Plan: PlanTeam}); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
	}
	goal, err := s.CreateGoal(ctx, CreateGoalParams{
		ID:       "goal-sso",
		TenantID: "acme",
		Title:    "Support SSO login",
		Why:      "Enterprise auth requirement",
		State:    GoalStateDraft,
	})
	if err != nil {
		t.Fatalf("seed goal: %v", err)
	}
	confirmedTheme, err := s.CreateTheme(ctx, Theme{
		ID:          "theme-auth",
		TenantID:    "acme",
		Title:       "Authentication",
		Description: "Sign-in and session flows",
		GoalID:      goal.ID,
	})
	if err != nil {
		t.Fatalf("seed confirmed theme: %v", err)
	}
	proposedTheme, err := s.ProposeTheme(ctx, Theme{
		ID:          "theme-proposed",
		TenantID:    "acme",
		Title:       "Unconfirmed Area",
		Description: "Pending confirmation",
		GoalID:      goal.ID,
	})
	if err != nil {
		t.Fatalf("seed proposed theme: %v", err)
	}
	archivedTheme, err := s.CreateTheme(ctx, Theme{
		ID:       "theme-archived",
		TenantID: "acme",
		Title:    "Legacy Area",
	})
	if err != nil {
		t.Fatalf("seed archived theme: %v", err)
	}
	archivedTheme, err = s.ArchiveTheme(ctx, "acme", archivedTheme.ID)
	if err != nil {
		t.Fatalf("archive theme: %v", err)
	}
	ticket, err := s.UpsertTicket(ctx, UpsertTicketParams{
		ID:         "tkt-sso-1",
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#1082",
		State:      TicketStateTriaged,
		Title:      "Validate SAML state parameter",
		Body:       "Verify callback state parameter against CSRF nonce.",
		Owner:      "acme",
		Repo:       "boop",
	})
	if err != nil {
		t.Fatalf("seed ticket: %v", err)
	}
	return goal, confirmedTheme, proposedTheme, archivedTheme, ticket
}

func TestBOOP572_RecordPlanEnforcesConfirmedThemesAndPersistsDurably(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	goal, confirmedTheme, proposedTheme, archivedTheme, ticket := seedPlanFixture(t, s)

	// 1. Refuses item with empty theme_id (ErrPlanItemThemeRequired + ErrInvalidPlan).
	if _, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-acme-boop-0000000001",
		Items: []PlanItemInput{
			{
				ThemeID:          "   ",
				TicketID:         ticket.ID,
				Title:            "Add callback check",
				Scope:            "Verify state parameter",
				DefinitionOfDone: "Unit tests cover mismatch",
			},
		},
	}); !errors.Is(err, ErrPlanItemThemeRequired) || !errors.Is(err, ErrInvalidPlan) {
		t.Fatalf("empty theme_id err = %v, want ErrInvalidPlan + ErrPlanItemThemeRequired", err)
	}

	// 2. Refuses item referencing a proposed theme (ErrThemeNotConfirmed).
	if _, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-acme-boop-0000000002",
		Items: []PlanItemInput{
			{
				ThemeID:          proposedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Add callback check",
				Scope:            "Verify state parameter",
				DefinitionOfDone: "Unit tests cover mismatch",
			},
		},
	}); !errors.Is(err, ErrThemeNotConfirmed) || !errors.Is(err, ErrInvalidPlan) {
		t.Fatalf("proposed theme err = %v, want ErrInvalidPlan + ErrThemeNotConfirmed", err)
	}

	// 3. Refuses item referencing an archived theme (ErrThemeNotConfirmed).
	if _, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-acme-boop-0000000003",
		Items: []PlanItemInput{
			{
				ThemeID:          archivedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Add callback check",
				Scope:            "Verify state parameter",
				DefinitionOfDone: "Unit tests cover mismatch",
			},
		},
	}); !errors.Is(err, ErrThemeNotConfirmed) || !errors.Is(err, ErrInvalidPlan) {
		t.Fatalf("archived theme err = %v, want ErrInvalidPlan + ErrThemeNotConfirmed", err)
	}

	// 4. Succeeds with confirmed theme, persists plans + plan_items durably,
	// creates proposed theme rows for tenant confirmation, transitions draft
	// goal -> active, and transitions triaged ticket -> planned.
	recorded, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID:          "acme",
		GoalID:            goal.ID,
		RunID:             "boop-planning-acme-boop-1111111111",
		Status:            PlanStatusReady,
		InputTicketDigest: ticket.BodyDigest,
		InputRepoRef:      "main",
		InputRepoSHA:      "0123456789abcdef0123456789abcdef01234567",
		Items: []PlanItemInput{
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Validate SAML callback state",
				Branch:           "boop/plan-sso-state",
				Scope:            "Enforce constant-time state verification on SAML callback.",
				DefinitionOfDone: "Rejects mismatched state with 403 and passes unit tests.",
				State:            PlanItemStatePlanned,
			},
		},
		ProposedThemes: []PlanProposedTheme{
			{
				Title:       "SSO Audit Logging",
				Description: "Track enterprise SSO login failures",
			},
		},
	})
	if err != nil {
		t.Fatalf("RecordPlan: %v", err)
	}
	if recorded.Status != PlanStatusReady || recorded.GoalID != goal.ID || recorded.InputTicketDigest != ticket.BodyDigest {
		t.Fatalf("recorded plan metadata = %+v", recorded)
	}
	if len(recorded.Items) != 1 || len(recorded.ThemeGroups) != 1 {
		t.Fatalf("recorded items=%d groups=%d, want 1 and 1", len(recorded.Items), len(recorded.ThemeGroups))
	}
	if recorded.ThemeGroups[0].ThemeID != confirmedTheme.ID || recorded.ThemeGroups[0].Title != confirmedTheme.Title {
		t.Fatalf("theme group = %+v, want %q", recorded.ThemeGroups[0], confirmedTheme.Title)
	}
	if len(recorded.ProposedThemes) != 1 || recorded.ProposedThemes[0].ThemeID == "" {
		t.Fatalf("proposed themes = %+v, want 1 persisted proposal with theme_id", recorded.ProposedThemes)
	}

	// Verify proposed theme landed in themes table in state='proposed' (never confirmed).
	propRow, err := s.GetTheme(ctx, "acme", recorded.ProposedThemes[0].ThemeID)
	if err != nil {
		t.Fatalf("GetTheme proposed: %v", err)
	}
	if propRow.State != ThemeStateProposed || propRow.Title != "SSO Audit Logging" {
		t.Fatalf("proposed theme row = %+v, want state=proposed title=SSO Audit Logging", propRow)
	}

	// Verify draft goal transitioned to active.
	updatedGoal, err := s.GetGoal(ctx, "acme", goal.ID)
	if err != nil {
		t.Fatalf("GetGoal: %v", err)
	}
	if updatedGoal.State != GoalStateActive {
		t.Errorf("goal state = %q, want active", updatedGoal.State)
	}

	// Verify triaged ticket transitioned to planned.
	updatedTicket, err := s.GetTicket(ctx, "acme", ticket.ID)
	if err != nil {
		t.Fatalf("GetTicket: %v", err)
	}
	if updatedTicket.State != TicketStatePlanned {
		t.Errorf("ticket state = %q, want planned", updatedTicket.State)
	}

	// Verify GetPlanByRunID and GetLatestPlanForGoal hydrate the same data.
	byRun, err := s.GetPlanByRunID(ctx, recorded.RunID)
	if err != nil {
		t.Fatalf("GetPlanByRunID: %v", err)
	}
	if byRun.ID != recorded.ID || len(byRun.ThemeGroups) != 1 || len(byRun.Items) != 1 {
		t.Fatalf("GetPlanByRunID = %+v", byRun)
	}
	latest, err := s.GetLatestPlanForGoal(ctx, "acme", goal.ID)
	if err != nil {
		t.Fatalf("GetLatestPlanForGoal: %v", err)
	}
	if latest.ID != recorded.ID || len(latest.ThemeGroups) != 1 {
		t.Fatalf("GetLatestPlanForGoal = %+v", latest)
	}

	// 5. Idempotent retry on duplicate run_id keeps plan.ID and replaces items.
	retried, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID:          "acme",
		GoalID:            goal.ID,
		RunID:             recorded.RunID,
		Status:            PlanStatusInFlight,
		InputTicketDigest: ticket.BodyDigest,
		InputRepoRef:      "main",
		InputRepoSHA:      "0123456789abcdef0123456789abcdef01234567",
		Items: []PlanItemInput{
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Validate SAML callback state (updated)",
				Branch:           "boop/plan-sso-state",
				PRNumber:         42,
				PRURL:            "https://github.com/acme/boop/pull/42",
				Scope:            "Updated scope",
				DefinitionOfDone: "Updated DoD",
				State:            PlanItemStateInReview,
			},
		},
	})
	if err != nil {
		t.Fatalf("RecordPlan retry: %v", err)
	}
	if retried.ID != recorded.ID {
		t.Errorf("retry changed plan id from %q to %q", recorded.ID, retried.ID)
	}
	if retried.Status != PlanStatusInFlight || len(retried.Items) != 1 || retried.Items[0].PRNumber != 42 {
		t.Fatalf("retried plan = %+v", retried)
	}

	// 6. Terminal goal states (met / abandoned) are NEVER overwritten by RecordPlan.
	metState := GoalStateMet
	if _, err := s.UpdateGoal(ctx, "acme", goal.ID, UpdateGoalParams{State: &metState}); err != nil {
		t.Fatalf("mark goal met: %v", err)
	}
	time.Sleep(2 * time.Millisecond)
	if _, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-acme-boop-2222222222",
		Items: []PlanItemInput{
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Follow-up item",
				Scope:            "Follow-up scope",
				DefinitionOfDone: "Follow-up DoD",
			},
		},
	}); err != nil {
		t.Fatalf("RecordPlan against met goal: %v", err)
	}
	metGoal, err := s.GetGoal(ctx, "acme", goal.ID)
	if err != nil {
		t.Fatalf("GetGoal met: %v", err)
	}
	if metGoal.State != GoalStateMet {
		t.Errorf("met goal state overwritten to %q, want met", metGoal.State)
	}
}

func TestBOOP572_PlanIsolationRunIDCollisionAndTenantCascade(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	goal, confirmedTheme, _, _, ticket := seedPlanFixture(t, s)

	betaGoal, err := s.CreateGoal(ctx, CreateGoalParams{
		ID:       "goal-beta",
		TenantID: "beta",
		Title:    "Beta goal",
		State:    GoalStateDraft,
	})
	if err != nil {
		t.Fatalf("seed beta goal: %v", err)
	}
	betaTheme, err := s.CreateTheme(ctx, Theme{
		ID:       "theme-beta",
		TenantID: "beta",
		Title:    "Beta Theme",
	})
	if err != nil {
		t.Fatalf("seed beta theme: %v", err)
	}
	betaTicket, err := s.UpsertTicket(ctx, UpsertTicketParams{
		ID:         "tkt-beta",
		TenantID:   "beta",
		Source:     TicketSourceAuthored,
		ExternalID: "beta-1",
		State:      TicketStateNew,
		Title:      "Beta ticket",
	})
	if err != nil {
		t.Fatalf("seed beta ticket: %v", err)
	}

	// Cross-tenant theme is rejected as ErrThemeNotConfirmed.
	if _, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-cross-theme",
		Items: []PlanItemInput{
			{
				ThemeID:          betaTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Cross-tenant theme",
				Scope:            "Scope",
				DefinitionOfDone: "DoD",
			},
		},
	}); !errors.Is(err, ErrThemeNotConfirmed) {
		t.Fatalf("cross-tenant theme err = %v, want ErrThemeNotConfirmed", err)
	}

	// Cross-tenant ticket is rejected as ErrTicketNotFound.
	if _, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    "boop-planning-cross-ticket",
		Items: []PlanItemInput{
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         betaTicket.ID,
				Title:            "Cross-tenant ticket",
				Scope:            "Scope",
				DefinitionOfDone: "DoD",
			},
		},
	}); !errors.Is(err, ErrTicketNotFound) {
		t.Fatalf("cross-tenant ticket err = %v, want ErrTicketNotFound", err)
	}

	// Cross-tenant goal is rejected as ErrUnknownGoal.
	if _, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   betaGoal.ID,
		RunID:    "boop-planning-cross-goal",
		Items: []PlanItemInput{
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Cross-tenant goal",
				Scope:            "Scope",
				DefinitionOfDone: "DoD",
			},
		},
	}); !errors.Is(err, ErrUnknownGoal) {
		t.Fatalf("cross-tenant goal err = %v, want ErrUnknownGoal", err)
	}

	// Record valid plan for acme.
	const sharedRunID = "boop-planning-acme-boop-9999999999"
	if _, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   goal.ID,
		RunID:    sharedRunID,
		Items: []PlanItemInput{
			{
				ThemeID:          confirmedTheme.ID,
				TicketID:         ticket.ID,
				Title:            "Acme item",
				Scope:            "Scope",
				DefinitionOfDone: "DoD",
			},
		},
	}); err != nil {
		t.Fatalf("record acme plan: %v", err)
	}

	// Beta cannot read acme's plan via GetLatestPlanForGoal.
	if _, err := s.GetLatestPlanForGoal(ctx, "beta", goal.ID); !errors.Is(err, ErrUnknownPlan) {
		t.Fatalf("cross-tenant GetLatestPlanForGoal err = %v, want ErrUnknownPlan", err)
	}

	// Beta cannot hijack acme's run_id.
	if _, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "beta",
		GoalID:   betaGoal.ID,
		RunID:    sharedRunID,
		Items: []PlanItemInput{
			{
				ThemeID:          betaTheme.ID,
				TicketID:         betaTicket.ID,
				Title:            "Hijack",
				Scope:            "Scope",
				DefinitionOfDone: "DoD",
			},
		},
	}); !errors.Is(err, ErrInvalidPlan) {
		t.Fatalf("cross-tenant run_id hijack err = %v, want ErrInvalidPlan", err)
	}

	// Deleting tenant cascades cleanly to plans and plan_items without FK errors.
	if _, err := s.db.ExecContext(ctx, `DELETE FROM tenants WHERE id = 'acme'`); err != nil {
		t.Fatalf("delete tenant acme: %v", err)
	}
	if _, err := s.GetPlanByRunID(ctx, sharedRunID); !errors.Is(err, ErrUnknownPlan) {
		t.Fatalf("plan survived tenant delete: err = %v, want ErrUnknownPlan", err)
	}
}
