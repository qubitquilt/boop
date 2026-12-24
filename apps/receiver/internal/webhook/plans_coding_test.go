package webhook

// BOOP-573 (#1083): HTTP handler tests for
// POST /api/runs/{id}/coding-result.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

const codingRunID = "boop-coding-acme-boop-7777777777"

func postCodingResultForTest(t *testing.T, h *Handler, runID, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/coding-result", bytes.NewReader(raw))
	req.SetPathValue("id", runID)
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	rec := httptest.NewRecorder()
	h.RecordCodingResult(rec, req)
	return rec
}

func TestBOOP573_CodingResultEndpointGuardsAndRecords(t *testing.T) {
	fx := newPlanAPIFixture(t)
	ctx := context.Background()

	now := time.Now().UTC()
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
		RunID:    planningRunID,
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
	itemID := plan.Items[0].ID

	h := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  fx.st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	validBody := map[string]any{
		"plan_id":      plan.ID,
		"plan_item_id": itemID,
		"owner":        "acme",
		"repo":         "boop",
		"pr_number":    7,
		"pr_url":       "https://github.com/acme/boop/pull/7",
		"cost_usd":     1.25,
	}

	// No token -> 401.
	rec := postCodingResultForTest(t, h, codingRunID, "", validBody)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("no-token status = %d, want 401", rec.Code)
	}

	// A planning-facet run's token cannot record a coding result.
	rec = postCodingResultForTest(t, h, planningRunID, attemptToken(t, planningRunID), validBody)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("planning-facet status = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}

	// Missing plan_id -> 400.
	rec = postCodingResultForTest(t, h, codingRunID, attemptToken(t, codingRunID), map[string]any{
		"plan_item_id": itemID,
		"cost_usd":     0.5,
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing plan_id status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}

	// Run not yet persisted -> 202: the runner's retry relies on this
	// contract while its run row lands (same as POST /plan).
	const unknownRunID = "boop-coding-acme-boop-0000000000"
	rec = postCodingResultForTest(t, h, unknownRunID, attemptToken(t, unknownRunID), validBody)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("unknown run status = %d, want 202 (body=%s)", rec.Code, rec.Body.String())
	}

	// Unknown plan item -> 404.
	rec = postCodingResultForTest(t, h, codingRunID, attemptToken(t, codingRunID), map[string]any{
		"plan_id":      plan.ID,
		"plan_item_id": "no-such-item",
		"cost_usd":     0.5,
	})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown item status = %d, want 404 (body=%s)", rec.Code, rec.Body.String())
	}

	// Valid coding outcome -> 200 with the updated plan: cost
	// recorded, PR coordinates on the item, item in_review.
	rec = postCodingResultForTest(t, h, codingRunID, attemptToken(t, codingRunID), validBody)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	var decoded struct {
		CodingCostUSD *float32 `json:"coding_cost_usd"`
		Items         []struct {
			ID       string `json:"id"`
			PRNumber int    `json:"pr_number"`
			State    string `json:"state"`
		} `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode response: %v (body=%s)", err, rec.Body.String())
	}
	if decoded.CodingCostUSD == nil || *decoded.CodingCostUSD != 1.25 {
		t.Fatalf("coding_cost_usd = %v, want 1.25", decoded.CodingCostUSD)
	}
	if len(decoded.Items) != 1 || decoded.Items[0].PRNumber != 7 || decoded.Items[0].State != string(store.PlanItemStateInReview) {
		t.Fatalf("items = %+v, want one in_review item with pr_number 7", decoded.Items)
	}
}
