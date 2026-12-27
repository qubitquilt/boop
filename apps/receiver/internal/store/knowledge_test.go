package store

// BOOP-575 (#1085): the learning runner's durable knowledge entries.
//
// The recording rules are the trust envelope's: no run behind an
// entry, no entry; only a confirmed theme holds entries; an impact
// claim needs PR or ticket evidence; goal progress needs a goal
// with criteria to measure against.

import (
	"context"
	"errors"
	"testing"
	"time"
)

// seedKnowledgeRun writes one tenant-scoped learning run row.
func seedKnowledgeRun(t *testing.T, s *Store, tenantID, runID string) {
	t.Helper()
	if _, err := s.UpsertRun(context.Background(), Run{
		ID:         runID,
		TenantID:   tenantID,
		Owner:      "acme",
		Repo:       "boop",
		AnchorType: string(AnchorTypeBranch),
		AnchorRef:  "refs/heads/main",
		CommitSHA:  "abc1234",
		Status:     StatusPending,
		StartedAt:  time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed knowledge run %s: %v", runID, err)
	}
}

// seedKnowledgeTicket writes one ticket in the tenant.
func seedKnowledgeTicket(t *testing.T, s *Store, tenantID, externalID string) Ticket {
	t.Helper()
	num := 42
	ticket, err := s.UpsertTicket(context.Background(), UpsertTicketParams{
		TenantID:   tenantID,
		Source:     TicketSourceGitHubIssue,
		ExternalID: externalID,
		State:      TicketStateInReview,
		Title:      "Validate SSO callback state",
		Body:       "Enforce constant-time verification.",
		Owner:      "acme",
		Repo:       "boop",
		Number:     &num,
	})
	if err != nil {
		t.Fatalf("seed knowledge ticket: %v", err)
	}
	return ticket
}

func TestBOOP575_RecordKnowledgeEntryRecordsProvenanceAndCountsUnderTheTheme(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)
	theme, err := s.CreateTheme(ctx, Theme{TenantID: "acme", Title: "Authentication"})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}
	ticket := seedKnowledgeTicket(t, s, "acme", "acme/boop#42")
	goal, err := s.CreateGoal(ctx, CreateGoalParams{
		TenantID: "acme",
		Title:    "SSO hardening",
		Criteria: []GoalCriterionInput{
			{Dimension: CriterionDimensionTicketCompletion, Question: "Did it deliver?"},
		},
	})
	if err != nil {
		t.Fatalf("CreateGoal: %v", err)
	}
	seedKnowledgeRun(t, s, "acme", "run-learn-1")

	entry, err := s.RecordKnowledgeEntry(ctx, RecordKnowledgeEntryParams{
		TenantID:     "acme",
		ThemeID:      theme.ID,
		RunID:        "run-learn-1",
		TicketID:     ticket.ID,
		CommitSHA:    "abc1234",
		PRRef:        "acme/boop#7",
		Body:         "Learned from base-branch push acme/boop@abc1234: SSO callbacks now verify in constant time.",
		Impact:       "SSO callbacks now verify in constant time via acme/boop#7.",
		GoalID:       goal.ID,
		GoalProgress: "Goal measured: ticket-completion 0.90 vs threshold 0.80 (met).",
		Confidence:   0.85,
	})
	if err != nil {
		t.Fatalf("RecordKnowledgeEntry: %v", err)
	}
	if entry.ID == "" || entry.LearnedAt.IsZero() {
		t.Fatalf("entry = %+v, want id and learned_at stamped", entry)
	}
	if entry.RunID != "run-learn-1" || entry.TicketID != ticket.ID || entry.PRRef != "acme/boop#7" {
		t.Fatalf("entry provenance = %+v", entry)
	}

	entries, err := s.ListKnowledgeEntries(ctx, "acme", theme.ID)
	if err != nil {
		t.Fatalf("ListKnowledgeEntries: %v", err)
	}
	if len(entries) != 1 || entries[0].ID != entry.ID {
		t.Fatalf("entries = %+v, want the recorded entry", entries)
	}

	// The recording also groups one theme entry, so the theme
	// list's entry count stays truthful.
	gotTheme, err := s.GetTheme(ctx, "acme", theme.ID)
	if err != nil {
		t.Fatalf("GetTheme: %v", err)
	}
	if gotTheme.EntryCount != 1 {
		t.Fatalf("theme entry count = %d, want 1", gotTheme.EntryCount)
	}
}

func TestBOOP575_RecordKnowledgeEntryRefusals(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)
	if _, err := s.UpsertTenant(ctx, Tenant{ID: "globex", DisplayName: "Globex", Plan: PlanSolo}); err != nil {
		t.Fatalf("seed second tenant: %v", err)
	}
	confirmed, err := s.CreateTheme(ctx, Theme{TenantID: "acme", Title: "Authentication"})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}
	proposed, err := s.ProposeTheme(ctx, Theme{TenantID: "acme", Title: "Billing"})
	if err != nil {
		t.Fatalf("ProposeTheme: %v", err)
	}
	ticket := seedKnowledgeTicket(t, s, "acme", "acme/boop#42")
	bareGoal, err := s.CreateGoal(ctx, CreateGoalParams{TenantID: "acme", Title: "No criteria yet"})
	if err != nil {
		t.Fatalf("CreateGoal: %v", err)
	}
	seedKnowledgeRun(t, s, "acme", "run-acme-1")
	seedKnowledgeRun(t, s, "globex", "run-globex-1")

	base := RecordKnowledgeEntryParams{
		TenantID:   "acme",
		ThemeID:    confirmed.ID,
		RunID:      "run-acme-1",
		TicketID:   ticket.ID,
		CommitSHA:  "abc1234",
		Body:       "Learned something durable.",
		Confidence: 0.8,
	}
	cases := []struct {
		name   string
		mutate func(p *RecordKnowledgeEntryParams)
		want   error
	}{
		{"proposed theme", func(p *RecordKnowledgeEntryParams) { p.ThemeID = proposed.ID }, ErrThemeNotConfirmed},
		{"no run", func(p *RecordKnowledgeEntryParams) { p.RunID = "" }, ErrInvalidKnowledgeEntry},
		{"unknown run", func(p *RecordKnowledgeEntryParams) { p.RunID = "run-missing" }, ErrInvalidKnowledgeEntry},
		{"other tenant run", func(p *RecordKnowledgeEntryParams) { p.RunID = "run-globex-1" }, ErrInvalidKnowledgeEntry},
		{"no ticket or commit", func(p *RecordKnowledgeEntryParams) { p.TicketID = ""; p.CommitSHA = "" }, ErrInvalidKnowledgeEntry},
		{"impact without evidence", func(p *RecordKnowledgeEntryParams) { p.TicketID = ""; p.Impact = "claimed impact" }, ErrInvalidKnowledgeEntry},
		{"confidence out of range", func(p *RecordKnowledgeEntryParams) { p.Confidence = 1.5 }, ErrInvalidKnowledgeEntry},
		{"empty body", func(p *RecordKnowledgeEntryParams) { p.Body = "  " }, ErrInvalidKnowledgeEntry},
		{"goal progress without goal", func(p *RecordKnowledgeEntryParams) { p.GoalProgress = "progress" }, ErrInvalidKnowledgeEntry},
		{"goal without criteria", func(p *RecordKnowledgeEntryParams) { p.GoalID = bareGoal.ID }, ErrInvalidKnowledgeEntry},
		{"unknown ticket", func(p *RecordKnowledgeEntryParams) { p.TicketID = "tkt-missing" }, ErrTicketNotFound},
		{"unknown theme", func(p *RecordKnowledgeEntryParams) { p.ThemeID = "theme-missing" }, ErrUnknownTheme},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := base
			tc.mutate(&p)
			if _, err := s.RecordKnowledgeEntry(ctx, p); !errors.Is(err, tc.want) {
				t.Fatalf("RecordKnowledgeEntry err = %v, want %v", err, tc.want)
			}
		})
	}

	entries, err := s.ListKnowledgeEntries(ctx, "acme", confirmed.ID)
	if err != nil {
		t.Fatalf("ListKnowledgeEntries: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("entries = %d, want every refusal to record nothing", len(entries))
	}
}

func TestBOOP575_ListKnowledgeEntriesFailsClosedForUnknownTheme(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)
	if _, err := s.ListKnowledgeEntries(ctx, "acme", "theme-missing"); !errors.Is(err, ErrUnknownTheme) {
		t.Fatalf("unknown theme err = %v, want ErrUnknownTheme", err)
	}
}

func TestBOOP575_RecordThemeEntryRefusesUnconfirmedTheme(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedThemeTenant(t, s)
	proposed, err := s.ProposeTheme(ctx, Theme{TenantID: "acme", Title: "Billing"})
	if err != nil {
		t.Fatalf("ProposeTheme: %v", err)
	}
	if _, err := s.RecordThemeEntry(ctx, "acme", proposed.ID); !errors.Is(err, ErrThemeNotConfirmed) {
		t.Fatalf("RecordThemeEntry on proposed theme err = %v, want ErrThemeNotConfirmed", err)
	}
	confirmed, err := s.CreateTheme(ctx, Theme{TenantID: "acme", Title: "Authentication"})
	if err != nil {
		t.Fatalf("CreateTheme: %v", err)
	}
	if _, err := s.RecordThemeEntry(ctx, "acme", confirmed.ID); err != nil {
		t.Fatalf("RecordThemeEntry on confirmed theme: %v", err)
	}
}

func TestBOOP575_TheLearningProfileSeedIsReadOnlyAndPushRoutesToIt(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	profile, err := s.GetProfile(ctx, ProfileLearning)
	if err != nil {
		t.Fatalf("GetProfile(learning): %v", err)
	}
	wantPerms := map[string]string{
		"contents":      "read",
		"metadata":      "read",
		"issues":        "read",
		"pull_requests": "read",
	}
	if len(profile.TokenPermissions) != len(wantPerms) {
		t.Fatalf("learning permissions = %v, want exactly %v", profile.TokenPermissions, wantPerms)
	}
	for name, level := range wantPerms {
		if profile.TokenPermissions[name] != level {
			t.Fatalf("learning permission %q = %q, want %q (full set %v)", name, profile.TokenPermissions[name], level, profile.TokenPermissions)
		}
	}
	if profile.RepositoryScope != "repo" {
		t.Fatalf("learning repository_scope = %q, want repo", profile.RepositoryScope)
	}
	if profile.Engine != EngineOpencode {
		t.Fatalf("learning engine = %q, want %q", profile.Engine, EngineOpencode)
	}
	if profile.JobDeadlineSeconds != 900 {
		t.Fatalf("learning job_deadline_seconds = %d, want 900", profile.JobDeadlineSeconds)
	}
	if profile.ResourceClass != ResourceClassLight {
		t.Fatalf("learning resource_class = %q, want %q", profile.ResourceClass, ResourceClassLight)
	}
	if profile.HasDispatchScope() {
		t.Fatalf("learning profile must hold no workflow:dispatch scope, enabled_tools=%v", profile.EnabledTools)
	}

	rule, err := s.GetRoutingRule(ctx, "", "push")
	if err != nil {
		t.Fatalf("GetRoutingRule(push): %v", err)
	}
	if !rule.Enabled || rule.ProfileName != ProfileLearning {
		t.Fatalf("push routing rule = %+v, want enabled -> learning", rule)
	}
}
