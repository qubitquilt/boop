package webhook

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func TestBOOP556_AcceptanceHandlersNilStoreReturns503(t *testing.T) {
	h := &Handler{logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	cases := []struct {
		name    string
		handler http.HandlerFunc
		params  map[string]string
	}{
		{"run results", h.TenantRunAcceptanceResults, map[string]string{"id": "acme", "runID": "r1"}},
		{"pr results", h.TenantPRAcceptanceResults, map[string]string{"id": "acme", "owner": "acme", "repo": "widget", "number": "42"}},
		{"goal results", h.TenantGoalAcceptanceResults, map[string]string{"id": "acme", "goalId": "g1"}},
		{"pr merge records", h.TenantPRMergeRecords, map[string]string{"id": "acme", "owner": "acme", "repo": "widget", "number": "42"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/api/tenants/acme", nil)
			for k, v := range tc.params {
				req.SetPathValue(k, v)
			}
			rec := httptest.NewRecorder()
			tc.handler(rec, req)
			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("got %d, want 503", rec.Code)
			}
		})
	}
}

func TestBOOP556_AcceptanceAndMergeRecordHandlers(t *testing.T) {
	st := storetest.Open(t)
	defer func() { _ = st.Close() }()
	ctx := context.Background()
	h := &Handler{store: st, logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}

	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "acme", Plan: store.PlanTeam}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	goal, err := st.CreateGoal(ctx, store.CreateGoalParams{
		ID: "goal-acceptance", TenantID: "acme", Title: "Ship SSO",
		State: store.GoalStateActive,
		Criteria: []store.GoalCriterionInput{
			{Dimension: store.CriterionDimensionTicketCompletion, Question: "Does it deliver the ticket?"},
			{Dimension: store.CriterionDimensionCodeCorrectness, Question: "Is it safe?"},
		},
	})
	if err != nil {
		t.Fatalf("seed goal: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	const runID = "boop-acme-widget-42-acceptance"
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: runID, TenantID: "acme", Owner: "acme", Repo: "widget", PRNumber: 42,
		CommitSHA: "abc1234", Facet: store.ProfileReview, Status: store.StatusSucceeded,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if err := st.UpsertRunVerdict(ctx, store.RunVerdict{
		RunID: runID, Attempt: 1, Outcome: store.VerdictOutcomeNotMet,
		TicketCompletion: store.DimensionVerdict{Met: true, Score: 0.91, Threshold: 0.8, Source: store.VerdictSourceJev, Reason: "Delivered"},
		CodeCorrectness:  store.DimensionVerdict{Met: false, Score: 0.62, Threshold: 0.8, Source: store.VerdictSourceJev, Reason: "Two findings block the change."},
		Missing:          []string{"Nil pointer dereference"},
	}); err != nil {
		t.Fatalf("seed verdict: %v", err)
	}
	theme, err := st.CreateTheme(ctx, store.Theme{ID: "theme-1", TenantID: "acme", Title: "Auth", GoalID: goal.ID})
	if err != nil {
		t.Fatalf("seed theme: %v", err)
	}
	ticket, err := st.UpsertTicket(ctx, store.UpsertTicketParams{
		ID: "tkt-1", TenantID: "acme", Source: store.TicketSourceGitHubIssue,
		ExternalID: "acme/widget#42", State: store.TicketStateTriaged,
		Title: "Add SSO", Body: "SSO support", Owner: "acme", Repo: "widget",
	})
	if err != nil {
		t.Fatalf("seed ticket: %v", err)
	}
	plan, err := st.RecordPlan(ctx, store.RecordPlanParams{
		TenantID: "acme", GoalID: goal.ID, RunID: "boop-planning-acme-1",
		Items: []store.PlanItemInput{{ThemeID: theme.ID, TicketID: ticket.ID, Title: "Add SSO", Scope: "SSO", DefinitionOfDone: "Tests"}},
	})
	if err != nil {
		t.Fatalf("seed plan: %v", err)
	}
	item := plan.Items[0]
	if _, err := st.RecordCodingOutcome(ctx, store.CodingOutcomeParams{
		TenantID: "acme", PlanID: plan.ID, ItemID: item.ID,
		Owner: "acme", Repo: "widget", PRNumber: 42, CostUSD: 0.5,
	}); err != nil {
		t.Fatalf("seed coding outcome: %v", err)
	}
	if _, err := st.RecordMerge(ctx, store.RecordMergeParams{
		TenantID: "acme", PlanID: plan.ID, PlanItemID: item.ID,
		ForemanRunID: "boop-foreman-1", GoalID: goal.ID,
		Owner: "acme", Repo: "widget", PRNumber: 42,
		HeadSHA: "abc1234", VerdictOutcome: store.VerdictOutcomeNotMet,
		Outcome: store.MergeOutcomeRefused,
	}); err != nil {
		t.Fatalf("seed merge record: %v", err)
	}

	call := func(handler http.HandlerFunc, params map[string]string) (int, []byte) {
		req := httptest.NewRequest(http.MethodGet, "/api/tenants/acme", nil)
		for k, v := range params {
			req.SetPathValue(k, v)
		}
		rec := httptest.NewRecorder()
		handler(rec, req)
		return rec.Code, rec.Body.Bytes()
	}

	runParams := map[string]string{"id": "acme", "runID": runID}
	code, body := call(h.TenantRunAcceptanceResults, runParams)
	if code != http.StatusOK {
		t.Fatalf("run acceptance results = %d: %s", code, body)
	}
	var runBody openapi.TenantAcceptanceResultsResponse
	if err := json.Unmarshal(body, &runBody); err != nil {
		t.Fatalf("unmarshal run results: %v", err)
	}
	if len(runBody.Results) != 2 || runBody.Results[0].Met != true || runBody.Results[1].Met != false ||
		runBody.Results[1].Confidence == nil || *runBody.Results[1].Confidence != 0.62 ||
		len(runBody.Results[1].Evidence) != 1 || runBody.Results[1].Evidence[0] != "Nil pointer dereference" {
		t.Fatalf("run results = %+v", runBody.Results)
	}

	prParams := map[string]string{"id": "acme", "owner": "acme", "repo": "widget", "number": "42"}
	code, body = call(h.TenantPRAcceptanceResults, prParams)
	if code != http.StatusOK {
		t.Fatalf("pr acceptance results = %d: %s", code, body)
	}
	var prBody openapi.TenantAcceptanceResultsResponse
	if err := json.Unmarshal(body, &prBody); err != nil {
		t.Fatalf("unmarshal pr results: %v", err)
	}
	if len(prBody.Results) != 2 || prBody.Results[0].RunId == nil || *prBody.Results[0].RunId != runID {
		t.Fatalf("pr results = %+v", prBody.Results)
	}

	// A newer in-flight run without a verdict must not hide the earlier verdict.
	const inFlightID = "boop-acme-widget-42-acceptance-running"
	inFlightNow := time.Now().UTC().Truncate(time.Microsecond)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: inFlightID, TenantID: "acme", Owner: "acme", Repo: "widget", PRNumber: 42,
		CommitSHA: "def5678", Facet: store.ProfileReview, Status: store.StatusRunning,
		StartedAt: inFlightNow, CreatedAt: inFlightNow, UpdatedAt: inFlightNow,
	}); err != nil {
		t.Fatalf("seed in-flight run: %v", err)
	}
	code, body = call(h.TenantPRAcceptanceResults, prParams)
	if code != http.StatusOK {
		t.Fatalf("pr acceptance results with in-flight run = %d: %s", code, body)
	}
	var inFlightBody openapi.TenantAcceptanceResultsResponse
	if err := json.Unmarshal(body, &inFlightBody); err != nil {
		t.Fatalf("unmarshal pr results with in-flight run: %v", err)
	}
	if len(inFlightBody.Results) != 2 || inFlightBody.Results[0].RunId == nil || *inFlightBody.Results[0].RunId != runID {
		t.Fatalf("pr results with in-flight run = %+v, want earlier verdict", inFlightBody.Results)
	}

	code, body = call(h.TenantGoalAcceptanceResults, map[string]string{"id": "acme", "goalId": goal.ID})
	if code != http.StatusOK {
		t.Fatalf("goal acceptance results = %d: %s", code, body)
	}
	var goalBody openapi.TenantAcceptanceResultsResponse
	if err := json.Unmarshal(body, &goalBody); err != nil {
		t.Fatalf("unmarshal goal results: %v", err)
	}
	if len(goalBody.Results) != 2 || goalBody.Results[0].Question != "Does it deliver the ticket?" || goalBody.Results[1].Met {
		t.Fatalf("goal results = %+v", goalBody.Results)
	}

	code, body = call(h.TenantPRMergeRecords, prParams)
	if code != http.StatusOK {
		t.Fatalf("pr merge records = %d: %s", code, body)
	}
	var mergeBody openapi.TenantMergeRecordsResponse
	if err := json.Unmarshal(body, &mergeBody); err != nil {
		t.Fatalf("unmarshal merge records: %v", err)
	}
	if len(mergeBody.Records) != 1 || mergeBody.Records[0].Outcome != openapi.MergeRecordOutcomeMergeRefusedByBranchProtection ||
		mergeBody.Records[0].ForemanRunId == nil || *mergeBody.Records[0].ForemanRunId != "boop-foreman-1" {
		t.Fatalf("merge records = %+v", mergeBody.Records)
	}

	// Unknown goal / run / pr return 404; missing verdict returns an empty list.
	if code, _ := call(h.TenantRunAcceptanceResults, map[string]string{"id": "acme", "runID": "no-such-run"}); code != http.StatusNotFound {
		t.Fatalf("unknown run = %d, want 404", code)
	}
	if code, _ := call(h.TenantGoalAcceptanceResults, map[string]string{"id": "acme", "goalId": "no-such-goal"}); code != http.StatusNotFound {
		t.Fatalf("unknown goal = %d, want 404", code)
	}
	if code, _ := call(h.TenantPRAcceptanceResults, map[string]string{"id": "acme", "owner": "acme", "repo": "widget", "number": "999"}); code != http.StatusNotFound {
		t.Fatalf("unknown pr = %d, want 404", code)
	}
}
