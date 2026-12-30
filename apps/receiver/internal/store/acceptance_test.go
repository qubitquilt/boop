package store

// BOOP-556 (#1066): acceptance results projected from durable verdicts,
// plus the tenant-readable list of merge records for a pull request.

import (
	"context"
	"errors"
	"testing"
	"time"
)

func seedAcceptanceRun(t *testing.T, s *Store, id, tenantID, owner, repo string, prNumber int, facet string) {
	t.Helper()
	for _, tid := range []string{tenantID, "beta", "acme"} {
		if _, err := s.UpsertTenant(context.Background(), Tenant{ID: tid, DisplayName: tid, Plan: PlanTeam}); err != nil {
			t.Fatalf("seed tenant %s: %v", tid, err)
		}
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	if _, err := s.UpsertRun(context.Background(), Run{
		ID:        id,
		TenantID:  tenantID,
		Owner:     owner,
		Repo:      repo,
		PRNumber:  prNumber,
		CommitSHA: "abc1234def5678",
		Facet:     facet,
		Status:    StatusSucceeded,
		StartedAt: now,
		CreatedAt: now,
		UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run %s: %v", id, err)
	}
}

func TestBOOP556_AcceptanceResultsForRunCarriesCriterionAnswerConfidenceMetAndEvidence(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-widget-42-abc1234"
	seedAcceptanceRun(t, s, runID, "acme", "acme", "widget", 42, ProfileReview)

	verdict := RunVerdict{
		RunID:   runID,
		Attempt: 1,
		Outcome: VerdictOutcomeNotMet,
		TicketCompletion: DimensionVerdict{
			Met: true, Score: 0.91, Threshold: 0.8,
			Source: VerdictSourceJev, Reason: "The change delivers what the ticket asked for.",
		},
		CodeCorrectness: DimensionVerdict{
			Met: false, Score: 0.62, Threshold: 0.8,
			Source: VerdictSourceJev, Reason: "Two findings block the change.",
		},
		Missing: []string{"Nil pointer dereference in handler", "Unchecked error return"},
	}
	if err := s.UpsertRunVerdict(ctx, verdict); err != nil {
		t.Fatalf("upsert verdict: %v", err)
	}

	got, err := s.AcceptanceResultsForRun(ctx, "acme", runID)
	if err != nil {
		t.Fatalf("acceptance results: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("results = %d, want 2", len(got))
	}
	ticket, code := got[0], got[1]
	if ticket.Dimension != CriterionDimensionTicketCompletion || ticket.Question != defaultCriterionQuestion(CriterionDimensionTicketCompletion) {
		t.Fatalf("ticket criterion = %+v", ticket)
	}
	if ticket.Confidence == nil || *ticket.Confidence != 0.91 || ticket.Threshold != 0.8 || !ticket.Met {
		t.Fatalf("ticket measurement = %+v", ticket)
	}
	if ticket.Answer != "The change delivers what the ticket asked for." {
		t.Fatalf("ticket answer = %q", ticket.Answer)
	}
	// Evidence carries the missing findings, never a duplicate of answer.
	if len(ticket.Evidence) != 2 || ticket.Evidence[0] != "Nil pointer dereference in handler" {
		t.Fatalf("ticket evidence = %v, want the two findings without the answer", ticket.Evidence)
	}
	if code.Dimension != CriterionDimensionCodeCorrectness || code.Met || code.Confidence == nil || *code.Confidence != 0.62 {
		t.Fatalf("code measurement = %+v", code)
	}
	if len(code.Evidence) != 2 || code.Evidence[0] != "Nil pointer dereference in handler" || code.Evidence[1] != "Unchecked error return" {
		t.Fatalf("code evidence = %v, want the two blocking findings only", code.Evidence)
	}
	if code.Source != VerdictSourceJev || code.RecordedAt.IsZero() {
		t.Fatalf("code provenance = %+v", code)
	}

	// Tenant isolation: another tenant cannot read this run's verdict.
	if _, err := s.AcceptanceResultsForRun(ctx, "beta", runID); !errors.Is(err, ErrUnknownRun) {
		t.Fatalf("cross-tenant read err = %v, want ErrUnknownRun", err)
	}
}

func TestBOOP556_AcceptanceResultsForPRUsesLatestReviewVerdict(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const olderID = "boop-acme-widget-42-review-old"
	const newerID = "boop-acme-widget-42-review-new"
	seedAcceptanceRun(t, s, olderID, "acme", "acme", "widget", 42, ProfileReview)
	time.Sleep(2 * time.Millisecond)
	seedAcceptanceRun(t, s, newerID, "acme", "acme", "widget", 42, ProfileReview)

	if err := s.UpsertRunVerdict(ctx, RunVerdict{
		RunID: olderID, Attempt: 1, Outcome: VerdictOutcomeMet,
		TicketCompletion: DimensionVerdict{Met: true, Score: 0.9, Threshold: 0.8, Source: VerdictSourceDeterministic, Reason: "Old met"},
		CodeCorrectness:  DimensionVerdict{Met: true, Score: 0.9, Threshold: 0.8, Source: VerdictSourceDeterministic, Reason: "Old met"},
	}); err != nil {
		t.Fatalf("upsert older verdict: %v", err)
	}
	if err := s.UpsertRunVerdict(ctx, RunVerdict{
		RunID: newerID, Attempt: 1, Outcome: VerdictOutcomeNotMet,
		TicketCompletion: DimensionVerdict{Met: true, Score: 0.91, Threshold: 0.8, Source: VerdictSourceJev, Reason: "New ticket met"},
		CodeCorrectness:  DimensionVerdict{Met: false, Score: 0.5, Threshold: 0.8, Source: VerdictSourceJev, Reason: "New code failed"},
		Missing:          []string{"Blocking finding"},
	}); err != nil {
		t.Fatalf("upsert newer verdict: %v", err)
	}

	got, err := s.AcceptanceResultsForPR(ctx, "acme", "acme", "widget", 42)
	if err != nil {
		t.Fatalf("acceptance results for pr: %v", err)
	}
	if len(got) != 2 || got[0].RunID != newerID || got[1].RunID != newerID {
		t.Fatalf("pr results = %+v, want the newest review verdict", got)
	}
	if got[0].Question != defaultCriterionQuestion(CriterionDimensionTicketCompletion) {
		t.Fatalf("question = %q, want platform default", got[0].Question)
	}
	if got[1].Met || got[1].Answer != "New code failed" {
		t.Fatalf("code result = %+v, want not met with reason", got[1])
	}
}

func TestBOOP556_AcceptanceResultsForPRInFlightRunDoesNotHideEarlierVerdict(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const olderID = "boop-acme-widget-42-review-verdict"
	const inFlightID = "boop-acme-widget-42-review-running"
	seedAcceptanceRun(t, s, olderID, "acme", "acme", "widget", 42, ProfileReview)
	time.Sleep(2 * time.Millisecond)
	seedAcceptanceRun(t, s, inFlightID, "acme", "acme", "widget", 42, ProfileReview)

	if err := s.UpsertRunVerdict(ctx, RunVerdict{
		RunID: olderID, Attempt: 1, Outcome: VerdictOutcomeNotMet,
		TicketCompletion: DimensionVerdict{Met: true, Score: 0.91, Threshold: 0.8, Source: VerdictSourceJev, Reason: "Delivered"},
		CodeCorrectness:  DimensionVerdict{Met: false, Score: 0.62, Threshold: 0.8, Source: VerdictSourceJev, Reason: "Two findings block the change."},
		Missing:          []string{"Nil pointer dereference"},
	}); err != nil {
		t.Fatalf("upsert older verdict: %v", err)
	}

	got, err := s.AcceptanceResultsForPR(ctx, "acme", "acme", "widget", 42)
	if err != nil {
		t.Fatalf("acceptance results for pr: %v", err)
	}
	if len(got) != 2 || got[0].RunID != olderID || got[1].RunID != olderID {
		t.Fatalf("pr results = %+v, want the earlier recorded verdict, not the verdict-less newer run", got)
	}
	if !got[0].Met || got[1].Met {
		t.Fatalf("pr results = %+v, want ticket met and code not met at the criterion threshold", got)
	}
}

func TestBOOP556_MetDerivedFromConfidenceAgainstCriterionThreshold(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	const runID = "boop-acme-widget-42-threshold"
	seedAcceptanceRun(t, s, runID, "acme", "acme", "widget", 42, ProfileReview)
	// Deliberately disagree with the verdict's per-dimension flags: the
	// console's acceptanceOutcome trusts the measured `met` flag the store
	// projects, so the store must derive it from confidence against the
	// criterion's threshold.
	if err := s.UpsertRunVerdict(ctx, RunVerdict{
		RunID: runID, Attempt: 1, Outcome: VerdictOutcomeNotMet,
		TicketCompletion: DimensionVerdict{Met: false, Score: 0.86, Threshold: 0.8, Source: VerdictSourceJev, Reason: "Delivered"},
		CodeCorrectness:  DimensionVerdict{Met: true, Score: 0.75, Threshold: 0.8, Source: VerdictSourceJev, Reason: "One finding remains."},
		Missing:          []string{"Unchecked error return"},
	}); err != nil {
		t.Fatalf("upsert verdict: %v", err)
	}
	got, err := s.AcceptanceResultsForRun(ctx, "acme", runID)
	if err != nil {
		t.Fatalf("acceptance results: %v", err)
	}
	if len(got) != 2 || !got[0].Met || got[1].Met {
		t.Fatalf("met flags = (%v, %v), want (true, false) from confidence vs threshold", got[0].Met, got[1].Met)
	}
}

func TestBOOP556_AcceptanceResultsForGoalDerivesProgressAndLeavesUnscoredUnmeasured(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	goal, theme, _, _, ticket := seedPlanFixture(t, s)
	// Give the goal two scored criteria plus one the verdict does not score.
	customThreshold := 0.85
	updated, err := s.UpdateGoal(ctx, "acme", goal.ID, UpdateGoalParams{
		Criteria: &[]GoalCriterionInput{
			{Dimension: CriterionDimensionTicketCompletion, Question: "Does it deliver #1082?", Threshold: &customThreshold},
			{Dimension: CriterionDimensionCodeCorrectness, Question: "Is the code safe?", Threshold: nil},
			{Dimension: CriterionDimensionChangeClarity, Question: "Can a reader follow it?", Threshold: nil},
		},
	})
	if err != nil {
		t.Fatalf("update goal criteria: %v", err)
	}
	plan, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme",
		GoalID:   updated.ID,
		RunID:    "boop-planning-acme-boop-0000000201",
		Items: []PlanItemInput{{
			ThemeID:          theme.ID,
			TicketID:         ticket.ID,
			Title:            "Validate SAML callback state",
			Scope:            "Verify state parameter",
			DefinitionOfDone: "Unit tests cover mismatch",
		}},
	})
	if err != nil {
		t.Fatalf("record plan: %v", err)
	}
	item := plan.Items[0]
	if _, err := s.RecordCodingOutcome(ctx, CodingOutcomeParams{
		TenantID: "acme", PlanID: plan.ID, ItemID: item.ID,
		Owner: "acme", Repo: "widget", PRNumber: 42, CostUSD: 0.5,
	}); err != nil {
		t.Fatalf("record coding outcome: %v", err)
	}
	const reviewID = "boop-acme-widget-42-review-goal"
	seedAcceptanceRun(t, s, reviewID, "acme", "acme", "widget", 42, ProfileReview)
	if err := s.UpsertRunVerdict(ctx, RunVerdict{
		RunID: reviewID, Attempt: 1, Outcome: VerdictOutcomeNotMet,
		TicketCompletion: DimensionVerdict{Met: true, Score: 0.91, Threshold: customThreshold, Source: VerdictSourceJev, Reason: "Delivered"},
		CodeCorrectness:  DimensionVerdict{Met: false, Score: 0.62, Threshold: CriterionThresholdDefault, Source: VerdictSourceJev, Reason: "Two findings block the change."},
		Missing:          []string{"Nil pointer dereference"},
	}); err != nil {
		t.Fatalf("upsert verdict: %v", err)
	}

	got, err := s.AcceptanceResultsForGoal(ctx, "acme", updated.ID)
	if err != nil {
		t.Fatalf("acceptance results for goal: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("results = %d, want one per goal criterion", len(got))
	}
	// Goal's custom wording and threshold win for the scored dimensions.
	if got[0].Question != "Does it deliver #1082?" || got[0].Threshold != customThreshold || got[0].Confidence == nil || *got[0].Confidence != 0.91 || !got[0].Met {
		t.Fatalf("first result = %+v, want met at custom threshold", got[0])
	}
	if got[1].Question != "Is the code safe?" || got[1].Met || got[1].Confidence == nil || *got[1].Confidence != 0.62 {
		t.Fatalf("second result = %+v, want not met", got[1])
	}
	// The unscored third dimension is explicitly unmeasured, never met.
	if got[2].Dimension != CriterionDimensionChangeClarity || got[2].Confidence != nil || got[2].Met || got[2].Answer != "Not measured" {
		t.Fatalf("third result = %+v, want unmeasured", got[2])
	}
	if _, err := s.AcceptanceResultsForGoal(ctx, "beta", updated.ID); !errors.Is(err, ErrUnknownGoal) {
		t.Fatalf("cross-tenant goal err = %v, want ErrUnknownGoal", err)
	}
}

func TestBOOP556_ListMergeRecordsForPR(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	goal, theme, _, _, ticket := seedPlanFixture(t, s)
	plan, err := s.RecordPlan(ctx, RecordPlanParams{
		TenantID: "acme", GoalID: goal.ID,
		RunID: "boop-planning-acme-boop-0000000301",
		Items: []PlanItemInput{{
			ThemeID: theme.ID, TicketID: ticket.ID, Title: "Add callback check",
			Scope: "Verify state", DefinitionOfDone: "Unit tests",
		}},
	})
	if err != nil {
		t.Fatalf("record plan: %v", err)
	}
	item := plan.Items[0]
	if _, err := s.RecordCodingOutcome(ctx, CodingOutcomeParams{
		TenantID: "acme", PlanID: plan.ID, ItemID: item.ID,
		Owner: "acme", Repo: "widget", PRNumber: 42, CostUSD: 0.5,
	}); err != nil {
		t.Fatalf("record coding outcome: %v", err)
	}
	first, err := s.RecordMerge(ctx, RecordMergeParams{
		TenantID: "acme", PlanID: plan.ID, PlanItemID: item.ID,
		ForemanRunID: "boop-foreman-1", GoalID: goal.ID,
		Owner: "acme", Repo: "widget", PRNumber: 42,
		HeadSHA: "abc1234", MergeCommitSHA: "deadbeef",
		VerdictOutcome: VerdictOutcomeMet, GoalThresholdsMet: true,
		Outcome: MergeOutcomeMerged,
	})
	if err != nil {
		t.Fatalf("record merged: %v", err)
	}
	second, err := s.RecordMerge(ctx, RecordMergeParams{
		TenantID: "acme", PlanID: plan.ID, PlanItemID: item.ID,
		ForemanRunID: "boop-foreman-2", GoalID: goal.ID,
		Owner: "acme", Repo: "widget", PRNumber: 42,
		HeadSHA: "abc1234", VerdictOutcome: VerdictOutcomeMet,
		GoalThresholdsMet: true, Outcome: MergeOutcomeRefused,
	})
	if err != nil {
		t.Fatalf("record refusal: %v", err)
	}

	got, err := s.ListMergeRecordsForPR(ctx, "acme", "acme", "widget", 42)
	if err != nil {
		t.Fatalf("list merge records: %v", err)
	}
	if len(got) != 2 || got[0].ID != first.ID || got[1].ID != second.ID {
		t.Fatalf("merge records = %+v, want both in recording order", got)
	}
	if got[0].Outcome != MergeOutcomeMerged || got[0].ForemanRunID != "boop-foreman-1" || got[0].CreatedAt.IsZero() {
		t.Fatalf("first record = %+v", got[0])
	}
	if got[1].Outcome != MergeOutcomeRefused || got[1].ForemanRunID != "boop-foreman-2" {
		t.Fatalf("second record = %+v", got[1])
	}
	other, err := s.ListMergeRecordsForPR(ctx, "beta", "acme", "widget", 42)
	if err != nil || len(other) != 0 {
		t.Fatalf("other tenant records = %+v, err = %v, want empty", other, err)
	}
}
