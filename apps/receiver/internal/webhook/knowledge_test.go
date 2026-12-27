package webhook

// BOOP-575 (#1085): HTTP handler tests for
// POST /api/runs/{id}/knowledge and
// GET /api/tenants/{id}/themes/{themeId}/knowledge.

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

const learningRunID = "boop-learning-acme-boop-6666666666"

func postKnowledgeForTest(t *testing.T, h *Handler, runID, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/runs/"+runID+"/knowledge", bytes.NewReader(raw))
	req.SetPathValue("id", runID)
	if token != "" {
		req.Header.Set("X-BOOP-Runner-Token", token)
	}
	rec := httptest.NewRecorder()
	h.RecordKnowledge(rec, req)
	return rec
}

func TestBOOP575_KnowledgeEndpointsGuardsAndRecords(t *testing.T) {
	fx := newPlanAPIFixture(t)
	ctx := context.Background()
	now := time.Now().UTC()
	if _, err := fx.st.UpsertRun(ctx, store.Run{
		ID: learningRunID, TenantID: "acme", Owner: "acme", Repo: "boop",
		Facet: store.ProfileLearning, AnchorType: string(store.AnchorTypeBranch),
		AnchorRef: "refs/heads/main", CommitSHA: "abc1234",
		Status: store.StatusRunning, StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed learning run: %v", err)
	}
	goalWithCriteria, err := fx.st.CreateGoal(ctx, store.CreateGoalParams{
		TenantID: "acme",
		Title:    "SSO hardening",
		Criteria: []store.GoalCriterionInput{
			{Dimension: store.CriterionDimensionTicketCompletion, Question: "Did it deliver?"},
		},
	})
	if err != nil {
		t.Fatalf("seed goal with criteria: %v", err)
	}
	h := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  fx.st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	validBody := map[string]any{
		"theme_id":      fx.confirmedTheme.ID,
		"ticket_id":     fx.ticket.ID,
		"commit_sha":    "abc1234",
		"pr_ref":        "acme/boop#42",
		"body":          "Learned from base-branch push acme/boop@abc1234: SSO callbacks verify in constant time.",
		"impact":        "SSO callbacks now verify in constant time via acme/boop#42.",
		"goal_id":       goalWithCriteria.ID,
		"goal_progress": "ticket-completion 0.90 vs threshold 0.80 (met)",
		"confidence":    0.85,
	}

	// No token -> 401.
	rec := postKnowledgeForTest(t, h, learningRunID, "", validBody)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("no-token status = %d, want 401", rec.Code)
	}
	// A planning-facet run's token cannot record knowledge.
	rec = postKnowledgeForTest(t, h, planningRunID, attemptToken(t, planningRunID), validBody)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("planning-facet status = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}
	// Missing theme_id -> 400.
	rec = postKnowledgeForTest(t, h, learningRunID, attemptToken(t, learningRunID), map[string]any{
		"body": "x", "confidence": 0.5,
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing theme_id status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}
	// Run not yet persisted -> 202 (the runner's retry contract).
	rec = postKnowledgeForTest(t, h, "boop-learning-acme-boop-0000000000", attemptToken(t, "boop-learning-acme-boop-0000000000"), validBody)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("unpersisted run status = %d, want 202", rec.Code)
	}
	// Unconfirmed theme -> 409.
	unconfirmedBody := map[string]any{
		"theme_id": fx.proposedTheme.ID, "ticket_id": fx.ticket.ID,
		"body": "x", "confidence": 0.5,
	}
	rec = postKnowledgeForTest(t, h, learningRunID, attemptToken(t, learningRunID), unconfirmedBody)
	if rec.Code != http.StatusConflict {
		t.Fatalf("unconfirmed theme status = %d, want 409 (body=%s)", rec.Code, rec.Body.String())
	}
	// Unknown theme -> 404.
	unknownThemeBody := map[string]any{
		"theme_id": "theme-missing", "ticket_id": fx.ticket.ID,
		"body": "x", "confidence": 0.5,
	}
	rec = postKnowledgeForTest(t, h, learningRunID, attemptToken(t, learningRunID), unknownThemeBody)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown theme status = %d, want 404 (body=%s)", rec.Code, rec.Body.String())
	}
	// Impact claim without PR/ticket evidence -> 422.
	unattributedBody := map[string]any{
		"theme_id": fx.confirmedTheme.ID, "commit_sha": "abc1234",
		"body": "x", "impact": "claimed without evidence", "confidence": 0.5,
	}
	rec = postKnowledgeForTest(t, h, learningRunID, attemptToken(t, learningRunID), unattributedBody)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("unattributed impact status = %d, want 422 (body=%s)", rec.Code, rec.Body.String())
	}
	// Confidence out of range -> 400.
	badConfidenceBody := map[string]any{
		"theme_id": fx.confirmedTheme.ID, "ticket_id": fx.ticket.ID,
		"body": "x", "confidence": 1.5,
	}
	rec = postKnowledgeForTest(t, h, learningRunID, attemptToken(t, learningRunID), badConfidenceBody)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("bad confidence status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}

	// Valid entry -> 200 with the stored record.
	rec = postKnowledgeForTest(t, h, learningRunID, attemptToken(t, learningRunID), validBody)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid entry status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	var entry map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &entry); err != nil {
		t.Fatalf("decode entry: %v", err)
	}
	if entry["run_id"] != learningRunID || entry["theme_id"] != fx.confirmedTheme.ID ||
		entry["ticket_id"] != fx.ticket.ID || entry["pr_ref"] != "acme/boop#42" {
		t.Fatalf("recorded entry = %v", entry)
	}
	if entry["learned_at"] == nil || entry["id"] == nil {
		t.Fatalf("recorded entry missing id/learned_at: %v", entry)
	}

	// Tenant read: the theme's entries come back newest first.
	getReq := httptest.NewRequest(http.MethodGet, "/api/tenants/acme/themes/"+fx.confirmedTheme.ID+"/knowledge", nil)
	getReq.SetPathValue("id", "acme")
	getReq.SetPathValue("themeId", fx.confirmedTheme.ID)
	getRec := httptest.NewRecorder()
	h.TenantThemeKnowledgeGet(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("tenant knowledge read status = %d, want 200 (body=%s)", getRec.Code, getRec.Body.String())
	}
	var listResp struct {
		Entries []map[string]any `json:"entries"`
	}
	if err := json.Unmarshal(getRec.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("decode knowledge list: %v", err)
	}
	if len(listResp.Entries) != 1 {
		t.Fatalf("tenant knowledge entries = %d, want 1 (%s)", len(listResp.Entries), getRec.Body.String())
	}

	// Unknown theme on the tenant read -> 404.
	getReq = httptest.NewRequest(http.MethodGet, "/api/tenants/acme/themes/theme-missing/knowledge", nil)
	getReq.SetPathValue("id", "acme")
	getReq.SetPathValue("themeId", "theme-missing")
	getRec = httptest.NewRecorder()
	h.TenantThemeKnowledgeGet(getRec, getReq)
	if getRec.Code != http.StatusNotFound {
		t.Fatalf("unknown theme read status = %d, want 404", getRec.Code)
	}
}
