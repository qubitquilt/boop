package webhook

// BOOP-574 (#1084): HTTP handler tests for the coding-foreman
// endpoints — tenant plan approval, merge records, and slice results.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

const foremanRunIDForTest = "boop-coding-foreman-acme-boop-8888888888"

func seedForemanPlan(t *testing.T, fx planAPIFixture, runID string) (store.Plan, string) {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UTC()
	if _, err := fx.st.UpsertRun(ctx, store.Run{
		ID: foremanRunIDForTest, TenantID: "acme", Owner: "acme", Repo: "boop",
		Facet: store.ProfileCodingForeman, AnchorType: string(store.AnchorTypeTicket), AnchorRef: fx.ticket.ID,
		Status: store.StatusRunning, StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed foreman run: %v", err)
	}
	if _, err := fx.st.UpsertRun(ctx, store.Run{
		ID: codingRunID, TenantID: "acme", Owner: "acme", Repo: "boop",
		Facet: store.ProfileCoding, AnchorType: string(store.AnchorTypeTicket), AnchorRef: fx.ticket.ID,
		Status: store.StatusRunning, StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed coding run: %v", err)
	}
	plan, err := fx.st.RecordPlan(ctx, store.RecordPlanParams{
		TenantID: "acme",
		GoalID:   fx.goal.ID,
		RunID:    runID,
		Items: []store.PlanItemInput{
			{
				ThemeID:          fx.confirmedTheme.ID,
				TicketID:         fx.ticket.ID,
				Title:            "Enforce SSO callback state",
				Branch:           "boop/plan-sso-state",
				Scope:            "Validate CSRF state parameter in callback.",
				DefinitionOfDone: "Unit tests cover valid and mismatched state.",
			},
		},
	})
	if err != nil {
		t.Fatalf("RecordPlan: %v", err)
	}
	if len(plan.Items) != 1 {
		t.Fatalf("plan items = %d, want 1", len(plan.Items))
	}
	return plan, plan.Items[0].ID
}

func newForemanTestHandler(fx planAPIFixture) *Handler {
	return &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  fx.st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
}

func postForemanEndpoint(t *testing.T, h *Handler, path, runID, token string, body any, serve func(http.ResponseWriter, *http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
	req.SetPathValue("id", runID)
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	rec := httptest.NewRecorder()
	serve(rec, req)
	return rec
}

func mergeRecordBody(planID, itemID, outcome string) map[string]any {
	body := map[string]any{
		"plan_id":             planID,
		"plan_item_id":        itemID,
		"goal_id":             "goal-sso",
		"owner":               "acme",
		"repo":                "boop",
		"pr_number":           7,
		"pr_url":              "https://github.com/acme/boop/pull/7",
		"head_sha":            "bbbbbbb2222222222222222222222222222222",
		"verdict_outcome":     "met",
		"goal_thresholds_met": true,
		"outcome":             outcome,
	}
	if outcome == "merged" {
		body["merge_commit_sha"] = "ccccccc3333333333333333333333333333333"
	}
	return body
}

func TestBOOP574_MergeRecordEndpointGuardsAndRecords(t *testing.T) {
	fx := newPlanAPIFixture(t)
	ctx := context.Background()
	plan, itemID := seedForemanPlan(t, fx, planningRunID)
	h := newForemanTestHandler(fx)
	path := "/api/runs/" + foremanRunIDForTest + "/merge-record"

	// No token -> 401.
	rec := postForemanEndpoint(t, h, path, foremanRunIDForTest, "", mergeRecordBody(plan.ID, itemID, "merged"), h.RecordMergeRecord)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("no-token status = %d, want 401", rec.Code)
	}
	// A coding-facet run cannot record merges.
	rec = postForemanEndpoint(t, h, path, codingRunID, attemptToken(t, codingRunID), mergeRecordBody(plan.ID, itemID, "merged"), h.RecordMergeRecord)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("coding-facet status = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}
	// Invalid outcome -> 400.
	rec = postForemanEndpoint(t, h, path, foremanRunIDForTest, attemptToken(t, foremanRunIDForTest), mergeRecordBody(plan.ID, itemID, "closed"), h.RecordMergeRecord)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid outcome status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}
	// Unknown plan -> 404.
	rec = postForemanEndpoint(t, h, path, foremanRunIDForTest, attemptToken(t, foremanRunIDForTest), mergeRecordBody("no-such-plan", itemID, "merged"), h.RecordMergeRecord)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown plan status = %d, want 404 (body=%s)", rec.Code, rec.Body.String())
	}
	// Merged -> 200, item done.
	rec = postForemanEndpoint(t, h, path, foremanRunIDForTest, attemptToken(t, foremanRunIDForTest), mergeRecordBody(plan.ID, itemID, "merged"), h.RecordMergeRecord)
	if rec.Code != http.StatusOK {
		t.Fatalf("merged status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	stored, err := fx.st.GetPlanByID(ctx, "acme", plan.ID)
	if err != nil {
		t.Fatalf("GetPlanByID: %v", err)
	}
	if stored.Items[0].State != store.PlanItemStateDone {
		t.Fatalf("item state after merged record = %q, want done", stored.Items[0].State)
	}
	records, err := fx.st.ListMergeRecordsForPlan(ctx, "acme", plan.ID)
	if err != nil {
		t.Fatalf("ListMergeRecordsForPlan: %v", err)
	}
	if len(records) != 1 || records[0].Outcome != store.MergeOutcomeMerged || records[0].ForemanRunID != foremanRunIDForTest {
		t.Fatalf("merge records = %+v, want one merged record from the foreman run", records)
	}
}

func TestBOOP574_MergeRefusalHaltsPlanViaEndpoint(t *testing.T) {
	fx := newPlanAPIFixture(t)
	ctx := context.Background()
	plan, itemID := seedForemanPlan(t, fx, planningRunID)
	h := newForemanTestHandler(fx)
	path := "/api/runs/" + foremanRunIDForTest + "/merge-record"

	rec := postForemanEndpoint(t, h, path, foremanRunIDForTest, attemptToken(t, foremanRunIDForTest), mergeRecordBody(plan.ID, itemID, "merge_refused_by_branch_protection"), h.RecordMergeRecord)
	if rec.Code != http.StatusOK {
		t.Fatalf("refused status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	stored, err := fx.st.GetPlanByID(ctx, "acme", plan.ID)
	if err != nil {
		t.Fatalf("GetPlanByID: %v", err)
	}
	if stored.Status != store.PlanStatusHalted {
		t.Fatalf("plan status after refusal = %q, want halted", stored.Status)
	}
	if stored.Items[0].State != store.PlanItemStateBlocked {
		t.Fatalf("item state after refusal = %q, want blocked", stored.Items[0].State)
	}
}

func TestBOOP574_SliceResultEndpointGuards(t *testing.T) {
	fx := newPlanAPIFixture(t)
	plan, _ := seedForemanPlan(t, fx, planningRunID)
	h := newForemanTestHandler(fx)
	path := "/api/runs/" + foremanRunIDForTest + "/foreman-slice-result"
	tok := attemptToken(t, foremanRunIDForTest)

	rec := postForemanEndpoint(t, h, path, foremanRunIDForTest, tok, map[string]any{
		"plan_id": plan.ID, "slice": "dispatch", "outcome": "dispatched",
	}, h.RecordForemanSliceResult)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid slice result status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	rec = postForemanEndpoint(t, h, path, foremanRunIDForTest, tok, map[string]any{
		"plan_id": "no-such-plan", "slice": "dispatch", "outcome": "dispatched",
	}, h.RecordForemanSliceResult)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown plan status = %d, want 404 (body=%s)", rec.Code, rec.Body.String())
	}
	rec = postForemanEndpoint(t, h, path, foremanRunIDForTest, tok, map[string]any{
		"plan_id": plan.ID, "slice": "dispatch",
	}, h.RecordForemanSliceResult)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing outcome status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}
	// A coding-facet run cannot report slice results.
	rec = postForemanEndpoint(t, h, path, codingRunID, attemptToken(t, codingRunID), map[string]any{
		"plan_id": plan.ID, "slice": "dispatch", "outcome": "dispatched",
	}, h.RecordForemanSliceResult)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("coding-facet status = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}
}

func TestBOOP574_TenantPlanApproveEndpoint(t *testing.T) {
	fx := newPlanAPIFixture(t)
	ctx := context.Background()
	plan, _ := seedForemanPlan(t, fx, planningRunID)
	h := newForemanTestHandler(fx)

	approve := func(planID string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/tenants/acme/plans/"+planID+"/approve", nil)
		req.SetPathValue("id", "acme")
		req.SetPathValue("planId", planID)
		rec := httptest.NewRecorder()
		h.TenantPlanApprove(rec, req)
		return rec
	}

	rec := approve("no-such-plan")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown plan approve status = %d, want 404 (body=%s)", rec.Code, rec.Body.String())
	}
	rec = approve(plan.ID)
	if rec.Code != http.StatusOK {
		t.Fatalf("approve status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	// F1 (round-2): the approved plan's wire body carries approved_at
	// with a timestamp value (raw body check; decode alone into a
	// pointer cannot distinguish present-timestamp from absent).
	approvedPlanRaw := rec.Body.String()
	if !strings.Contains(approvedPlanRaw, `"approved_at":"`) {
		t.Fatalf("approved plan body omits approved_at timestamp: %s", approvedPlanRaw)
	}
	var approvedWire struct {
		Plan struct {
			ApprovedAt string `json:"approved_at"`
		} `json:"plan"`
	}
	if err := json.Unmarshal([]byte(approvedPlanRaw), &approvedWire); err != nil {
		t.Fatalf("decode approved plan body: %v", err)
	}
	if _, err := time.Parse(time.RFC3339, approvedWire.Plan.ApprovedAt); err != nil {
		t.Fatalf("approved_at wire value %q is not a timestamp: %v", approvedWire.Plan.ApprovedAt, err)
	}
	stored, err := fx.st.GetPlanByID(ctx, "acme", plan.ID)
	if err != nil {
		t.Fatalf("GetPlanByID: %v", err)
	}
	if stored.Status != store.PlanStatusApproved || stored.ApprovedAt == nil {
		t.Fatalf("plan after approve = status %q approved_at %v, want approved with a time", stored.Status, stored.ApprovedAt)
	}
	rec = approve(plan.ID)
	if rec.Code != http.StatusConflict {
		t.Fatalf("second approve status = %d, want 409 (body=%s)", rec.Code, rec.Body.String())
	}
}
