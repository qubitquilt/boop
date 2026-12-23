package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestBOOP571_TriageVerdictRecordIdempotencyAndTransitions(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	for _, id := range []string{"acme", "beta"} {
		if _, err := s.UpsertTenant(ctx, Tenant{ID: id, DisplayName: id, Plan: PlanSolo}); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
	}

	tk, err := s.UpsertTicket(ctx, UpsertTicketParams{
		ID:         "tkt-101",
		TenantID:   "acme",
		Source:     TicketSourceGitHubIssue,
		ExternalID: "acme/boop#101",
		State:      TicketStateNew,
		Title:      "Checkout crashes on empty cart",
		Body:       "Steps to reproduce: open checkout with 0 items.",
	})
	if err != nil {
		t.Fatalf("seed ticket: %v", err)
	}

	// Recording a triaged verdict transitions new -> triaged atomically.
	recorded, err := s.RecordTriageVerdict(ctx, TriageVerdict{
		TenantID:     "acme",
		TicketID:     tk.ID,
		RunID:        "boop-triage-acme-boop-1111111111",
		Outcome:      TriageOutcomeTriaged,
		Reproducible: true,
		IsBug:        true,
		IsActionable: true,
		Reason:       "Confirmed nil cart panic in checkout handler.",
		Evidence:     []string{"apps/checkout/handler.go", "repro steps confirmed"},
		NextProfile:  ProfilePlanning,
	})
	if err != nil {
		t.Fatalf("RecordTriageVerdict: %v", err)
	}
	if recorded.Outcome != TriageOutcomeTriaged || !recorded.Reproducible || !recorded.IsBug || !recorded.IsActionable {
		t.Fatalf("recorded verdict = %+v", recorded)
	}
	if recorded.NextProfile != ProfilePlanning || len(recorded.Evidence) != 2 {
		t.Fatalf("recorded metadata = %+v", recorded)
	}

	after, err := s.GetTicket(ctx, "acme", tk.ID)
	if err != nil {
		t.Fatalf("GetTicket after triage: %v", err)
	}
	if after.State != TicketStateTriaged {
		t.Fatalf("ticket state = %q, want %q", after.State, TicketStateTriaged)
	}

	// Idempotent retry on the same run_id updates in place without duplicating rows.
	retried, err := s.RecordTriageVerdict(ctx, TriageVerdict{
		TenantID:     "acme",
		TicketID:     tk.ID,
		RunID:        "boop-triage-acme-boop-1111111111",
		Outcome:      TriageOutcomeNotRun,
		Reproducible: false,
		IsBug:        true,
		IsActionable: false,
		Reason:       "Repository checkout unavailable during retry.",
		Evidence:     []string{"checkout error"},
	})
	if err != nil {
		t.Fatalf("RecordTriageVerdict retry: %v", err)
	}
	if retried.ID != recorded.ID {
		t.Errorf("retry changed verdict id from %q to %q", recorded.ID, retried.ID)
	}
	if retried.Outcome != TriageOutcomeNotRun || retried.IsActionable {
		t.Errorf("retried verdict = %+v", retried)
	}
	afterRetry, err := s.GetTicket(ctx, "acme", tk.ID)
	if err != nil {
		t.Fatalf("GetTicket after retry: %v", err)
	}
	if afterRetry.State != TicketStateNotRun {
		t.Fatalf("ticket state after retry = %q, want %q", afterRetry.State, TicketStateNotRun)
	}

	// Second run_id supersedes latest verdict on GetLatestTriageVerdict.
	laterTime := time.Now().UTC().Add(time.Minute).Truncate(time.Microsecond)
	second, err := s.RecordTriageVerdict(ctx, TriageVerdict{
		TenantID:     "acme",
		TicketID:     tk.ID,
		RunID:        "boop-triage-acme-boop-2222222222",
		Outcome:      TriageOutcomeTriaged,
		Reproducible: true,
		IsBug:        true,
		IsActionable: true,
		Reason:       "Reproduced cleanly on rerun.",
		Evidence:     []string{"rerun confirmed"},
		NextProfile:  ProfilePlanning,
		RecordedAt:   laterTime,
	})
	if err != nil {
		t.Fatalf("RecordTriageVerdict second run: %v", err)
	}
	latest, err := s.GetLatestTriageVerdict(ctx, "acme", tk.ID)
	if err != nil {
		t.Fatalf("GetLatestTriageVerdict: %v", err)
	}
	if latest.ID != second.ID || latest.RunID != second.RunID {
		t.Fatalf("latest verdict = %+v, want %+v", latest, second)
	}

	// Batch lookup returns the latest verdict keyed by ticket ID.
	batch, err := s.GetLatestTriageVerdictsByTicketIDs(ctx, "acme", []string{tk.ID, "missing"})
	if err != nil {
		t.Fatalf("GetLatestTriageVerdictsByTicketIDs: %v", err)
	}
	if len(batch) != 1 || batch[tk.ID].ID != second.ID {
		t.Fatalf("batch = %+v, want single entry for %s", batch, tk.ID)
	}

	// Closed / done tickets preserve their terminal state when a late verdict arrives.
	if _, err := s.DB().ExecContext(ctx, `UPDATE tickets SET state = 'closed' WHERE id = $1`, tk.ID); err != nil {
		t.Fatalf("close ticket: %v", err)
	}
	if _, err := s.RecordTriageVerdict(ctx, TriageVerdict{
		TenantID:     "acme",
		TicketID:     tk.ID,
		RunID:        "boop-triage-acme-boop-3333333333",
		Outcome:      TriageOutcomeTriaged,
		Reproducible: true,
		IsBug:        true,
		IsActionable: false,
		Reason:       "Late verdict after issue closed.",
	}); err != nil {
		t.Fatalf("RecordTriageVerdict on closed ticket: %v", err)
	}
	closedTk, err := s.GetTicket(ctx, "acme", tk.ID)
	if err != nil {
		t.Fatalf("GetTicket closed: %v", err)
	}
	if closedTk.State != TicketStateClosed {
		t.Errorf("closed ticket regressed to %q", closedTk.State)
	}
}

func TestBOOP571_TriageVerdictConstraintsIsolationAndCascade(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()

	for _, id := range []string{"acme", "beta"} {
		if _, err := s.UpsertTenant(ctx, Tenant{ID: id, DisplayName: id, Plan: PlanSolo}); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
	}
	acmeTk, err := s.UpsertTicket(ctx, UpsertTicketParams{
		ID: "tkt-acme", TenantID: "acme", Source: TicketSourceGitHubIssue,
		ExternalID: "acme/r#1", State: TicketStateNew, Title: "Acme issue",
	})
	if err != nil {
		t.Fatalf("seed acme ticket: %v", err)
	}
	betaTk, err := s.UpsertTicket(ctx, UpsertTicketParams{
		ID: "tkt-beta", TenantID: "beta", Source: TicketSourceGitHubIssue,
		ExternalID: "beta/r#1", State: TicketStateNew, Title: "Beta issue",
	})
	if err != nil {
		t.Fatalf("seed beta ticket: %v", err)
	}

	// Validation errors fail closed with ErrInvalidTriageVerdict.
	for _, tc := range []struct {
		name string
		v    TriageVerdict
	}{
		{"invalid outcome", TriageVerdict{TenantID: "acme", TicketID: acmeTk.ID, RunID: "r1", Outcome: "planned", Reason: "x"}},
		{"blank reason", TriageVerdict{TenantID: "acme", TicketID: acmeTk.ID, RunID: "r2", Outcome: TriageOutcomeTriaged, Reason: "   "}},
		{"unknown next_profile", TriageVerdict{TenantID: "acme", TicketID: acmeTk.ID, RunID: "r3", Outcome: TriageOutcomeTriaged, Reason: "ok", NextProfile: "unknown-runner"}},
		{"missing run_id", TriageVerdict{TenantID: "acme", TicketID: acmeTk.ID, RunID: "", Outcome: TriageOutcomeTriaged, Reason: "ok"}},
	} {
		if _, err := s.RecordTriageVerdict(ctx, tc.v); !errors.Is(err, ErrInvalidTriageVerdict) {
			t.Errorf("%s: got %v, want ErrInvalidTriageVerdict", tc.name, err)
		}
	}

	// Cross-tenant write to acme's ticket under beta returns ErrTicketNotFound.
	if _, err := s.RecordTriageVerdict(ctx, TriageVerdict{
		TenantID: "beta", TicketID: acmeTk.ID, RunID: "r-cross",
		Outcome: TriageOutcomeTriaged, Reason: "cross tenant attempt",
	}); !errors.Is(err, ErrTicketNotFound) {
		t.Fatalf("cross-tenant write = %v, want ErrTicketNotFound", err)
	}

	// Record valid verdict for acme; beta cannot read it or hijack its run_id.
	if _, err := s.RecordTriageVerdict(ctx, TriageVerdict{
		TenantID: "acme", TicketID: acmeTk.ID, RunID: "r-acme-1",
		Outcome: TriageOutcomeTriaged, Reproducible: true, IsBug: true, IsActionable: true,
		Reason: "Confirmed bug.",
	}); err != nil {
		t.Fatalf("record acme verdict: %v", err)
	}
	if _, err := s.GetLatestTriageVerdict(ctx, "beta", acmeTk.ID); !errors.Is(err, ErrUnknownTriageVerdict) {
		t.Fatalf("cross-tenant read = %v, want ErrUnknownTriageVerdict", err)
	}
	if _, err := s.RecordTriageVerdict(ctx, TriageVerdict{
		TenantID: "beta", TicketID: betaTk.ID, RunID: "r-acme-1",
		Outcome: TriageOutcomeTriaged, Reason: "run_id collision across tenants",
	}); !errors.Is(err, ErrInvalidTriageVerdict) {
		t.Fatalf("run_id hijack across tenants = %v, want ErrInvalidTriageVerdict", err)
	}

	// Postgres CHECK constraints directly reject invalid outcome and blank reason.
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO ticket_triage_verdicts (id, tenant_id, ticket_id, run_id, outcome, reproducible, is_bug, is_actionable, reason)
		VALUES ('bad-outcome', 'acme', $1, 'r-bad-1', 'bogus', true, true, true, 'ok')
	`, acmeTk.ID); err == nil {
		t.Errorf("expected Postgres CHECK constraint to reject invalid outcome")
	}
	if _, err := s.db.ExecContext(ctx, `
		INSERT INTO ticket_triage_verdicts (id, tenant_id, ticket_id, run_id, outcome, reproducible, is_bug, is_actionable, reason)
		VALUES ('bad-reason', 'acme', $1, 'r-bad-2', 'triaged', true, true, true, '   ')
	`, acmeTk.ID); err == nil {
		t.Errorf("expected Postgres CHECK constraint to reject blank reason")
	}

	// Deleting tenant cascades to ticket_triage_verdicts.
	if _, err := s.db.ExecContext(ctx, `DELETE FROM tenants WHERE id = 'acme'`); err != nil {
		t.Fatalf("delete tenant acme: %v", err)
	}
	if _, err := s.GetTriageVerdictByRunID(ctx, "r-acme-1"); !errors.Is(err, ErrUnknownTriageVerdict) {
		t.Fatalf("verdict survived tenant delete: %v", err)
	}
}
