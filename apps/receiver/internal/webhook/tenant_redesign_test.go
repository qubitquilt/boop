package webhook

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

type stubWorkflowDispatcher struct {
	intents []DispatchIntent
	wfID    string
	err     error
}

func (s *stubWorkflowDispatcher) EnqueueDispatch(_ context.Context, intent DispatchIntent) (string, error) {
	s.intents = append(s.intents, intent)
	if s.err != nil {
		return "", s.err
	}
	if s.wfID != "" {
		return s.wfID, nil
	}
	return "wf-plan-test-1", nil
}

type redesignAPIFixture struct {
	srv      *httptest.Server
	wh       *Handler
	st       *store.Store
	sessions *auth.SessionManager
	goalID   string
}

func newRedesignAPIFixture(t *testing.T) redesignAPIFixture {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()

	if err := st.SeedRoutingRules(ctx, DefaultRoutingRules()); err != nil {
		t.Fatalf("seed routing rules: %v", err)
	}
	for _, id := range []string{"acme", "beta"} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{ID: id, DisplayName: id, Plan: store.PlanTeam}); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
	}
	for _, m := range []store.Membership{
		{TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice"},
		{TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob"},
		{TenantID: "beta", UserID: 999, Role: store.RoleAdmin, GitHubLogin: "carol"},
	} {
		if _, err := st.UpsertMembership(ctx, m); err != nil {
			t.Fatalf("seed membership: %v", err)
		}
	}
	goal, err := st.CreateGoal(ctx, store.CreateGoalParams{
		ID:       "goal-redesign-1",
		TenantID: "acme",
		Title:    "Ship unified knowledge hub",
		State:    store.GoalStateActive,
	})
	if err != nil {
		t.Fatalf("seed goal: %v", err)
	}

	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tenants/{id}/knowledge/learnings", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantLearningsList)))
	mux.HandleFunc("PUT /api/tenants/{id}/knowledge/learnings/{owner}/{repo}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantLearningPut)))
	mux.HandleFunc("GET /api/tenants/{id}/knowledge/rules", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantMinedRulesList)))
	mux.HandleFunc("POST /api/tenants/{id}/knowledge/rules/{ruleId}/approve", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantMinedRuleApprove)))
	mux.HandleFunc("DELETE /api/tenants/{id}/knowledge/rules/{ruleId}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantMinedRuleDelete)))
	mux.HandleFunc("GET /api/tenants/{id}/knowledge/risk-areas", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRiskAreasList)))
	mux.HandleFunc("POST /api/tenants/{id}/tickets", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantTicketCreate)))
	mux.HandleFunc("GET /api/tenants/{id}/tickets/{ticketId}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantTicketGet)))
	mux.HandleFunc("POST /api/tenants/{id}/goals/{goalId}/plan", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantGoalPlanKickoff)))
	mux.HandleFunc("GET /api/tenants/{id}/routing", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRoutingList)))
	mux.HandleFunc("PUT /api/tenants/{id}/routing/{eventType}", authH.RequireSession(authH.RequireTenantRole(store.RoleAdmin, wh.TenantRoutingPut)))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return redesignAPIFixture{srv: srv, wh: wh, st: st, sessions: sessions, goalID: goal.ID}
}

func mintRedesignToken(t *testing.T, sm *auth.SessionManager, userID int64, tenant string, role store.Role) string {
	t.Helper()
	tok, err := sm.Mint(tenant, userID, role)
	if err != nil {
		t.Fatalf("mint token: %v", err)
	}
	return tok
}

func TestTenantLearningPut_NilStoreReturns503(t *testing.T) {
	wh := &Handler{logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	req := httptest.NewRequest(http.MethodPut, "/api/tenants/acme/knowledge/learnings/acme/boop", strings.NewReader(`{"body":"x","expected_revision":0}`))
	req.SetPathValue("id", "acme")
	req.SetPathValue("owner", "acme")
	req.SetPathValue("repo", "boop")
	rec := httptest.NewRecorder()
	wh.TenantLearningPut(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("got %d, want 503", rec.Code)
	}
}

func TestTenantGoalPlanKickoff_NilStoreReturns503(t *testing.T) {
	wh := &Handler{logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	req := httptest.NewRequest(http.MethodPost, "/api/tenants/acme/goals/g1/plan", nil)
	req.SetPathValue("id", "acme")
	req.SetPathValue("goalId", "g1")
	rec := httptest.NewRecorder()
	wh.TenantGoalPlanKickoff(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("got %d, want 503", rec.Code)
	}
}

func TestTenantRedesign_AuthAndRBAC(t *testing.T) {
	fx := newRedesignAPIFixture(t)
	memberTok := mintRedesignToken(t, fx.sessions, 777, "acme", store.RoleMember)
	otherTok := mintRedesignToken(t, fx.sessions, 999, "beta", store.RoleAdmin)

	cases := []struct {
		name         string
		method       string
		path         string
		body         string
		wantMember   int
	}{
		{"list learnings", http.MethodGet, "/api/tenants/acme/knowledge/learnings", "", http.StatusOK},
		{"put learning", http.MethodPut, "/api/tenants/acme/knowledge/learnings/acme/boop", `{"body":"notes","expected_revision":0}`, http.StatusForbidden},
		{"list rules", http.MethodGet, "/api/tenants/acme/knowledge/rules", "", http.StatusOK},
		{"approve rule", http.MethodPost, "/api/tenants/acme/knowledge/rules/1/approve", "", http.StatusForbidden},
		{"delete rule", http.MethodDelete, "/api/tenants/acme/knowledge/rules/1", "", http.StatusForbidden},
		{"list risk areas", http.MethodGet, "/api/tenants/acme/knowledge/risk-areas", "", http.StatusOK},
		{"kickoff plan", http.MethodPost, "/api/tenants/acme/goals/" + fx.goalID + "/plan", "", http.StatusForbidden},
		{"list routing", http.MethodGet, "/api/tenants/acme/routing", "", http.StatusOK},
		{"put routing", http.MethodPut, "/api/tenants/acme/routing/issues", `{"enabled":false}`, http.StatusForbidden},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if code, _ := ticketAPI(t, fx.srv, "", tc.method, tc.path, tc.body); code != http.StatusUnauthorized {
				t.Fatalf("unauth got %d, want 401", code)
			}
			if code, _ := ticketAPI(t, fx.srv, otherTok, tc.method, tc.path, tc.body); code != http.StatusForbidden {
				t.Fatalf("cross-tenant got %d, want 403", code)
			}
			if code, body := ticketAPI(t, fx.srv, memberTok, tc.method, tc.path, tc.body); code != tc.wantMember {
				t.Fatalf("member got %d (%s), want %d", code, body, tc.wantMember)
			}
		})
	}
}

func TestTenantLearnings_ValidationConflictAndRoundTrip(t *testing.T) {
	fx := newRedesignAPIFixture(t)
	adminTok := mintRedesignToken(t, fx.sessions, 4242, "acme", store.RoleAdmin)
	path := "/api/tenants/acme/knowledge/learnings/acme/boop"

	// Omitted expected_revision must fail closed with 400 rather than defaulting to 0.
	if code, body := ticketAPI(t, fx.srv, adminTok, http.MethodPut, path, `{"body":"first"}`); code != http.StatusBadRequest || !strings.Contains(body, "expected_revision") {
		t.Fatalf("missing expected_revision: got %d (%s), want 400", code, body)
	}
	if code, _ := ticketAPI(t, fx.srv, adminTok, http.MethodPut, path, `{"body":"first","expected_revision":-1}`); code != http.StatusBadRequest {
		t.Fatalf("negative expected_revision: got %d, want 400", code)
	}

	code, body := ticketAPI(t, fx.srv, adminTok, http.MethodPut, path, `{"body":"v1","expected_revision":0}`)
	if code != http.StatusOK {
		t.Fatalf("create got %d (%s), want 200", code, body)
	}
	var created openapi.RepoLearning
	if err := json.Unmarshal([]byte(body), &created); err != nil || created.Revision != 1 {
		t.Fatalf("create decode: rev=%d err=%v", created.Revision, err)
	}

	code, body = ticketAPI(t, fx.srv, adminTok, http.MethodPut, path, `{"body":"v2","expected_revision":1}`)
	if code != http.StatusOK {
		t.Fatalf("update got %d (%s), want 200", code, body)
	}
	var updated openapi.RepoLearning
	if err := json.Unmarshal([]byte(body), &updated); err != nil || updated.Revision != 2 || updated.Body != "v2" {
		t.Fatalf("update decode: %+v err=%v", updated, err)
	}

	// Stale revision must return 409 Conflict.
	if code, body := ticketAPI(t, fx.srv, adminTok, http.MethodPut, path, `{"body":"stale","expected_revision":1}`); code != http.StatusConflict {
		t.Fatalf("stale update got %d (%s), want 409", code, body)
	}

	code, body = ticketAPI(t, fx.srv, adminTok, http.MethodGet, "/api/tenants/acme/knowledge/learnings", "")
	if code != http.StatusOK {
		t.Fatalf("list got %d (%s), want 200", code, body)
	}
	var list openapi.TenantLearningsResponse
	if err := json.Unmarshal([]byte(body), &list); err != nil || len(list.Learnings) != 1 || list.Learnings[0].Revision != 2 {
		t.Fatalf("list decode: %+v err=%v", list, err)
	}
}

func TestTenantMinedRules_ApproveDeleteAndRiskAreas(t *testing.T) {
	fx := newRedesignAPIFixture(t)
	adminTok := mintRedesignToken(t, fx.sessions, 4242, "acme", store.RoleAdmin)

	rule, err := fx.st.CreateMinedRule(context.Background(), store.MinedRule{
		TenantID:   "acme",
		RuleBody:   "Always check lease context before Job submission",
		SourcePRs:  json.RawMessage("null"),
		Confidence: 0.9,
	})
	if err != nil {
		t.Fatalf("seed rule: %v", err)
	}

	code, body := ticketAPI(t, fx.srv, adminTok, http.MethodGet, "/api/tenants/acme/knowledge/rules", "")
	if code != http.StatusOK {
		t.Fatalf("list rules got %d (%s), want 200", code, body)
	}
	var listed openapi.TenantMinedRulesResponse
	if err := json.Unmarshal([]byte(body), &listed); err != nil || len(listed.Candidates) != 1 || listed.Candidates[0].SourcePrs == nil {
		t.Fatalf("list rules decode (expected 1 candidate with non-nil source_prs): %+v err=%v", listed, err)
	}

	approvePath := fmt.Sprintf("/api/tenants/acme/knowledge/rules/%d/approve", rule.ID)
	if code, body := ticketAPI(t, fx.srv, adminTok, http.MethodPost, approvePath, ""); code != http.StatusOK || !strings.Contains(body, `"approved":true`) {
		t.Fatalf("approve got %d (%s), want 200 approved=true", code, body)
	}

	deletePath := fmt.Sprintf("/api/tenants/acme/knowledge/rules/%d", rule.ID)
	if code, _ := ticketAPI(t, fx.srv, adminTok, http.MethodDelete, deletePath, ""); code != http.StatusNoContent {
		t.Fatalf("delete got %d, want 204", code)
	}
	if code, _ := ticketAPI(t, fx.srv, adminTok, http.MethodDelete, deletePath, ""); code != http.StatusNotFound {
		t.Fatalf("missing delete got %d, want 404", code)
	}
	if code, _ := ticketAPI(t, fx.srv, adminTok, http.MethodPost, approvePath, ""); code != http.StatusNotFound {
		t.Fatalf("missing approve got %d, want 404", code)
	}

	if _, err := fx.st.CreateRiskArea(context.Background(), store.RiskArea{
		TenantID:      "acme",
		Owner:         "acme",
		Repo:          "boop",
		Path:          "internal/auth/session.go",
		LineStart:     40,
		LineEnd:       52,
		FixingPR:      "142",
		BugKind:       "key_rotation",
		SeverityAtFix: "blocking",
	}); err != nil {
		t.Fatalf("seed risk area: %v", err)
	}
	code, body = ticketAPI(t, fx.srv, adminTok, http.MethodGet, "/api/tenants/acme/knowledge/risk-areas", "")
	if code != http.StatusOK {
		t.Fatalf("risk areas got %d (%s), want 200", code, body)
	}
	var riskResp openapi.TenantRiskAreasResponse
	if err := json.Unmarshal([]byte(body), &riskResp); err != nil || len(riskResp.RiskAreas) != 1 {
		t.Fatalf("risk areas decode (expected 1 row): %+v err=%v", riskResp, err)
	}
	if ra := riskResp.RiskAreas[0]; ra.Path != "internal/auth/session.go" || ra.FixingPr != "142" || ra.BugKind != "key_rotation" {
		t.Fatalf("unexpected risk area mapping: %+v", ra)
	}
}

func TestTenantTicketCreate_AuthoredAndLineage(t *testing.T) {
	fx := newRedesignAPIFixture(t)
	memberTok := mintRedesignToken(t, fx.sessions, 777, "acme", store.RoleMember)

	if code, _ := ticketAPI(t, fx.srv, memberTok, http.MethodPost, "/api/tenants/acme/tickets", `{"title":"   "}`); code != http.StatusBadRequest {
		t.Fatalf("blank title got %d, want 400", code)
	}
	if code, body := ticketAPI(t, fx.srv, memberTok, http.MethodPost, "/api/tenants/acme/tickets", `{"title":"Orphan theme","theme_id":"theme-1"}`); code != http.StatusBadRequest || !strings.Contains(body, `"field":"theme_id"`) {
		t.Fatalf("theme without goal got %d (%s), want 400 theme_id", code, body)
	}
	if code, body := ticketAPI(t, fx.srv, memberTok, http.MethodPost, "/api/tenants/acme/tickets", `{"title":"Missing goal","goal_id":"no-such-goal"}`); code != http.StatusBadRequest || !strings.Contains(body, `"field":"goal_id"`) {
		t.Fatalf("unknown goal got %d (%s), want 400 goal_id", code, body)
	}

	payload := fmt.Sprintf(`{"title":"Add revision check","body":"Require expected_revision","owner":"acme","repo":"boop","goal_id":%q}`, fx.goalID)
	code, body := ticketAPI(t, fx.srv, memberTok, http.MethodPost, "/api/tenants/acme/tickets", payload)
	if code != http.StatusCreated {
		t.Fatalf("create ticket got %d (%s), want 201", code, body)
	}
	var created openapi.Ticket
	if err := json.Unmarshal([]byte(body), &created); err != nil || created.Source != "authored" {
		t.Fatalf("create ticket decode: %+v err=%v", created, err)
	}
	if err := fx.st.LinkTicketToPR(context.Background(), "acme", created.Id, "acme", "boop", 142); err != nil {
		t.Fatalf("link ticket to pr: %v", err)
	}

	code, body = ticketAPI(t, fx.srv, memberTok, http.MethodGet, "/api/tenants/acme/tickets/"+created.Id, "")
	if code != http.StatusOK {
		t.Fatalf("get ticket got %d (%s), want 200", code, body)
	}
	var detail openapi.TenantTicketDetailResponse
	if err := json.Unmarshal([]byte(body), &detail); err != nil || detail.Lineage == nil {
		t.Fatalf("get ticket decode (expected non-nil lineage): %+v err=%v", detail, err)
	}
	if len(detail.Lineage.Prs) != 1 || detail.Lineage.Prs[0] != "acme/boop#142" {
		t.Fatalf("expected lineage PR acme/boop#142, got %+v", detail.Lineage)
	}
}

func TestTenantGoalPlanKickoff_ErrorsAndQueued(t *testing.T) {
	fx := newRedesignAPIFixture(t)
	adminTok := mintRedesignToken(t, fx.sessions, 4242, "acme", store.RoleAdmin)
	path := "/api/tenants/acme/goals/" + fx.goalID + "/plan"

	// Zero linked tickets -> 400 (writeParamError).
	if code, body := ticketAPI(t, fx.srv, adminTok, http.MethodPost, path, ""); code != http.StatusBadRequest || !strings.Contains(body, `"field":"tickets"`) {
		t.Fatalf("no tickets got %d (%s), want 400 tickets", code, body)
	}

	// Link a ticket to the goal.
	if _, err := fx.st.UpsertTicket(context.Background(), store.UpsertTicketParams{
		ID:         "tkt-kickoff-1",
		TenantID:   "acme",
		Source:     store.TicketSourceAuthored,
		ExternalID: "authored:tkt-kickoff-1",
		State:      store.TicketStateTriaged,
		Title:      "Kickoff anchor ticket",
		Owner:      "acme",
		Repo:       "boop",
	}); err != nil {
		t.Fatalf("seed ticket: %v", err)
	}
	if _, _, err := fx.st.AdoptTicket(context.Background(), "acme", "tkt-kickoff-1", fx.goalID, nil, "alice"); err != nil {
		t.Fatalf("adopt ticket: %v", err)
	}

	// Dispatcher nil -> 503.
	if code, body := ticketAPI(t, fx.srv, adminTok, http.MethodPost, path, ""); code != http.StatusServiceUnavailable {
		t.Fatalf("nil dispatcher got %d (%s), want 503", code, body)
	}

	// Wire stub dispatcher -> 202 queued.
	disp := &stubWorkflowDispatcher{wfID: "wf-plan-42"}
	fx.wh.SetWorkflowDispatcher(disp)
	code, body := ticketAPI(t, fx.srv, adminTok, http.MethodPost, path, "")
	if code != http.StatusAccepted {
		t.Fatalf("kickoff got %d (%s), want 202", code, body)
	}
	var resp openapi.KickoffPlanResponse
	if err := json.Unmarshal([]byte(body), &resp); err != nil || resp.Status != "queued" || resp.WorkflowId != "wf-plan-42" || resp.GoalId != fx.goalID {
		t.Fatalf("kickoff decode: %+v err=%v", resp, err)
	}
	if len(disp.intents) != 1 || disp.intents[0].Facet != "planning" {
		t.Fatalf("expected 1 planning intent, got %+v", disp.intents)
	}
}

func TestTenantRouting_ListToggleAndBounds(t *testing.T) {
	fx := newRedesignAPIFixture(t)
	adminTok := mintRedesignToken(t, fx.sessions, 4242, "acme", store.RoleAdmin)

	code, body := ticketAPI(t, fx.srv, adminTok, http.MethodGet, "/api/tenants/acme/routing", "")
	if code != http.StatusOK {
		t.Fatalf("list routing got %d (%s), want 200", code, body)
	}
	var list openapi.TenantRoutingResponse
	if err := json.Unmarshal([]byte(body), &list); err != nil || len(list.Rules) == 0 {
		t.Fatalf("list routing decode: %+v err=%v", list, err)
	}

	if code, _ := ticketAPI(t, fx.srv, adminTok, http.MethodPut, "/api/tenants/acme/routing/nonexistent_event", `{"enabled":false}`); code != http.StatusBadRequest {
		t.Fatalf("unknown event got %d, want 400", code)
	}

	code, body = ticketAPI(t, fx.srv, adminTok, http.MethodPut, "/api/tenants/acme/routing/issues", `{"enabled":false}`)
	if code != http.StatusOK {
		t.Fatalf("toggle routing got %d (%s), want 200", code, body)
	}
	var rule openapi.TenantRoutingRule
	if err := json.Unmarshal([]byte(body), &rule); err != nil || rule.Enabled || !rule.Overridden {
		t.Fatalf("toggle decode: %+v err=%v", rule, err)
	}
}
