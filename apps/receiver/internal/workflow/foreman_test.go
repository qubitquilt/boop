package workflow

// BOOP-574 (#1084): the durable foreman workflow end to end against a
// real Postgres + DBOS instance — approval park, dispatch slice,
// coder completion, assess slice at verdict, merge, completion. The
// slice submitter is a recording fake; signals are delivered through
// the orchestrator's notify edge exactly as the HTTP handlers deliver
// them.

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/dbos-inc/dbos-transact-golang/dbos"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

type recordingSliceSubmitter struct {
	mu      sync.Mutex
	intents []webhook.ReviewIntent
}

func (f *recordingSliceSubmitter) SubmitIntent(_ context.Context, intent webhook.ReviewIntent) (webhook.Submission, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.intents = append(f.intents, intent)
	return webhook.Submission{JobName: intent.JobName(), Outcome: "accepted"}, nil
}

func (f *recordingSliceSubmitter) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.intents)
}

func (f *recordingSliceSubmitter) intentAt(i int) webhook.ReviewIntent {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.intents[i]
}

func waitForSlices(t *testing.T, f *recordingSliceSubmitter, want int) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		if f.count() >= want {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d slice submissions, got %d", want, f.count())
}

func TestBOOP574_ForemanWorkflowEndToEnd(t *testing.T) {
	ctx := context.Background()
	dsn, st := receiverDatabase(t)

	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "acme", Plan: store.PlanTeam}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	goal, err := st.CreateGoal(ctx, store.CreateGoalParams{
		ID: "goal-foreman", TenantID: "acme", Title: "Ship the thing", Why: "Acceptance",
		State: store.GoalStateActive,
		Criteria: []store.GoalCriterionInput{
			{Dimension: store.CriterionDimensionTicketCompletion, Question: "Does the change deliver the ticket?", Threshold: ptrFloat(0.8)},
			{Dimension: store.CriterionDimensionCodeCorrectness, Question: "Is the change correct and safe?", Threshold: ptrFloat(0.8)},
		},
	})
	if err != nil {
		t.Fatalf("seed goal: %v", err)
	}
	theme, err := st.CreateTheme(ctx, store.Theme{
		ID: "theme-foreman", TenantID: "acme", Title: "Foreman theme", GoalID: goal.ID,
	})
	if err != nil {
		t.Fatalf("seed theme: %v", err)
	}
	ticket, err := st.UpsertTicket(ctx, store.UpsertTicketParams{
		ID: "tkt-foreman", TenantID: "acme", Source: store.TicketSourceGitHubIssue,
		ExternalID: "acme/widgets#42", State: store.TicketStateTriaged, Title: "Build it",
	})
	if err != nil {
		t.Fatalf("seed ticket: %v", err)
	}
	plan, err := st.RecordPlan(ctx, store.RecordPlanParams{
		TenantID: "acme", GoalID: goal.ID, RunID: "boop-planning-acme-widgets-0000000574",
		InputRepoSHA: "aaaaaaa111111111111111111111111111111111",
		Items: []store.PlanItemInput{
			{
				ThemeID: theme.ID, TicketID: ticket.ID, Title: "Build the widget",
				Branch: "boop/widget", Scope: "Widget scope", DefinitionOfDone: "Widget done",
			},
		},
	})
	if err != nil {
		t.Fatalf("RecordPlan: %v", err)
	}
	item := plan.Items[0]

	submitter := &recordingSliceSubmitter{}
	opts := append(DispatchOptions(nil), ForemanOptions(submitter, st)...)
	orchestrator2, err := New(ctx, FromEnv(dsn, "boop-receiver-test", DefaultApplicationVersion), quietLogger(), opts...)
	if err != nil {
		t.Fatalf("start foreman orchestrator: %v", err)
	}
	t.Cleanup(func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = orchestrator2.Shutdown(shutCtx, 5*time.Second)
	})

	workflowID, err := orchestrator2.EnqueueForeman(ctx, webhook.ForemanInput{
		PlanID: plan.ID, TenantID: "acme", Owner: "acme", Repo: "widgets",
		BaseRef: "main", HeadSHA: "aaaaaaa111111111111111111111111111111111",
		CallerRunID: "boop-planning-acme-widgets-0000000574",
	})
	if err != nil {
		t.Fatalf("enqueue foreman: %v", err)
	}
	if workflowID != webhook.ForemanWorkflowID(plan.ID) {
		t.Fatalf("foreman workflow id = %q, want %q", workflowID, webhook.ForemanWorkflowID(plan.ID))
	}

	// The workflow parks on approval: no slice submits before it.
	time.Sleep(2 * time.Second)
	if got := submitter.count(); got != 0 {
		t.Fatalf("slices submitted before approval = %d, want 0", got)
	}
	if _, err := st.ApprovePlan(ctx, "acme", plan.ID, "octocat"); err != nil {
		t.Fatalf("ApprovePlan: %v", err)
	}
	if err := orchestrator2.NotifyForemanSignal(ctx, plan.ID, webhook.ForemanSignalApproval()); err != nil {
		t.Fatalf("notify approval: %v", err)
	}

	// Dispatch slice submits with the plan's items stamped.
	waitForSlices(t, submitter, 1)
	first := submitter.intentAt(0)
	if first.Profile != store.ProfileCodingForeman {
		t.Fatalf("dispatch slice profile = %q, want coding-foreman", first.Profile)
	}
	if !strings.Contains(first.ForemanSliceJSON, `"slice":"dispatch"`) || !strings.Contains(first.ForemanSliceJSON, item.ID) {
		t.Fatalf("dispatch slice json = %s, want dispatch slice naming the item", first.ForemanSliceJSON)
	}
	if err := orchestrator2.NotifyForemanSignal(ctx, plan.ID, webhook.ForemanSignalSlice("dispatched")); err != nil {
		t.Fatalf("notify dispatched: %v", err)
	}

	// Coder completes with a PR; the review verdict already stands.
	if _, err := st.RecordCodingOutcome(ctx, store.CodingOutcomeParams{
		TenantID: "acme", PlanID: plan.ID, ItemID: item.ID,
		Owner: "acme", Repo: "widgets", PRNumber: 42,
		PRURL: "https://github.com/acme/widgets/pull/42", CostUSD: 0.5,
	}); err != nil {
		t.Fatalf("RecordCodingOutcome: %v", err)
	}
	reviewRunID := "boop-review-acme-widgets-0000000042"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: reviewRunID, TenantID: "acme", Owner: "acme", Repo: "widgets", PRNumber: 42,
		CommitSHA: "bbbbbbb2222222222222222222222222222222", BaseRef: "main",
		InstallationID: 42, Facet: store.ProfileReview, Status: store.StatusSucceeded,
	}); err != nil {
		t.Fatalf("seed review run: %v", err)
	}
	if err := st.UpsertRunVerdict(ctx, store.RunVerdict{
		RunID: reviewRunID, Attempt: 1, Outcome: store.VerdictOutcomeMet,
		TicketCompletion: store.DimensionVerdict{Met: true, Score: 0.95, Threshold: 0.8, Source: store.VerdictSourceDeterministic},
		CodeCorrectness:  store.DimensionVerdict{Met: true, Score: 0.9, Threshold: 0.8, Source: store.VerdictSourceDeterministic},
	}); err != nil {
		t.Fatalf("seed verdict: %v", err)
	}
	if err := orchestrator2.NotifyForemanSignal(ctx, plan.ID, webhook.ForemanSignalCoderDone(item.ID)); err != nil {
		t.Fatalf("notify coder done: %v", err)
	}
	if err := orchestrator2.NotifyForemanSignal(ctx, plan.ID, webhook.ForemanSignalVerdict(item.ID)); err != nil {
		t.Fatalf("notify verdict: %v", err)
	}

	// Assess slice submits carrying the verdict and goal criteria.
	waitForSlices(t, submitter, 2)
	second := submitter.intentAt(1)
	if !strings.Contains(second.ForemanSliceJSON, `"slice":"assess"`) {
		t.Fatalf("assess slice json = %s, want assess slice", second.ForemanSliceJSON)
	}
	if !strings.Contains(second.ForemanSliceJSON, `"verdict":{"outcome":"met"`) {
		t.Fatalf("assess slice missing met verdict: %s", second.ForemanSliceJSON)
	}
	if !strings.Contains(second.ForemanSliceJSON, "ticket-completion") {
		t.Fatalf("assess slice missing goal criteria: %s", second.ForemanSliceJSON)
	}

	// The slice merges (recorded) and reports; the workflow completes
	// the plan.
	if _, err := st.RecordMerge(ctx, store.RecordMergeParams{
		TenantID: "acme", PlanID: plan.ID, PlanItemID: item.ID,
		ForemanRunID: first.JobName(), GoalID: goal.ID,
		Owner: "acme", Repo: "widgets", PRNumber: 42,
		HeadSHA:        "bbbbbbb2222222222222222222222222222222",
		MergeCommitSHA: "ccccccc3333333333333333333333333333333",
		VerdictOutcome: store.VerdictOutcomeMet, GoalThresholdsMet: true,
		Outcome: store.MergeOutcomeMerged,
	}); err != nil {
		t.Fatalf("RecordMerge: %v", err)
	}
	if err := orchestrator2.NotifyForemanSignal(ctx, plan.ID, webhook.ForemanSignalMerge(string(store.MergeOutcomeMerged))); err != nil {
		t.Fatalf("notify merge: %v", err)
	}
	if err := orchestrator2.NotifyForemanSignal(ctx, plan.ID, webhook.ForemanSignalSlice("merged")); err != nil {
		t.Fatalf("notify slice merged: %v", err)
	}

	handle, err := dbos.RetrieveWorkflow[ForemanOutcome](orchestrator2.DBOS(), workflowID)
	if err != nil {
		t.Fatalf("RetrieveWorkflow: %v", err)
	}
	outcome, err := handle.GetResult(dbos.WithHandleTimeout(30 * time.Second))
	if err != nil {
		t.Fatalf("GetResult: %v", err)
	}
	if outcome.Status != ForemanStatusCompleted || outcome.PlanID != plan.ID {
		t.Fatalf("foreman outcome = %+v, want completed for plan %s", outcome, plan.ID)
	}
	stored, err := st.GetPlanByID(ctx, "acme", plan.ID)
	if err != nil {
		t.Fatalf("GetPlanByID: %v", err)
	}
	if stored.Status != store.PlanStatusCompleted {
		t.Fatalf("final plan status = %q, want completed", stored.Status)
	}
}

func ptrFloat(v float64) *float64 { return &v }
