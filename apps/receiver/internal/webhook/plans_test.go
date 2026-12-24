package webhook

// BOOP-572 (#1082): HTTP handler tests for POST/GET /api/runs/{id}/plan
// and GET /api/tenants/{id}/goals/{goalId}/plan.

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

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

const planningRunID = "boop-planning-acme-boop-8888888888"

type planAPIFixture struct {
	srv            *httptest.Server
	st             *store.Store
	sessions       *auth.SessionManager
	goal           store.Goal
	confirmedTheme store.Theme
	proposedTheme  store.Theme
	ticket         store.Ticket
}

func newPlanAPIFixture(t *testing.T) planAPIFixture {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()

	for _, id := range []string{"acme", "beta"} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{ID: id, DisplayName: id, Plan: store.PlanTeam}); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
	}
	for _, m := range []store.Membership{
		{TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob"},
		{TenantID: "beta", UserID: 999, Role: store.RoleMember, GitHubLogin: "carol"},
	} {
		if _, err := st.UpsertMembership(ctx, m); err != nil {
			t.Fatalf("seed membership: %v", err)
		}
	}

	goal, err := st.CreateGoal(ctx, store.CreateGoalParams{
		ID:       "goal-sso",
		TenantID: "acme",
		Title:    "Support SSO login",
		State:    store.GoalStateDraft,
	})
	if err != nil {
		t.Fatalf("seed goal: %v", err)
	}
	confirmedTheme, err := st.CreateTheme(ctx, store.Theme{
		ID:          "theme-auth",
		TenantID:    "acme",
		Title:       "Authentication",
		Description: "Sessions and SSO flows",
		GoalID:      goal.ID,
	})
	if err != nil {
		t.Fatalf("seed confirmed theme: %v", err)
	}
	proposedTheme, err := st.ProposeTheme(ctx, store.Theme{
		ID:          "theme-unconfirmed",
		TenantID:    "acme",
		Title:       "Audit Logging",
		Description: "Pending confirmation",
		GoalID:      goal.ID,
	})
	if err != nil {
		t.Fatalf("seed proposed theme: %v", err)
	}
	ticket, err := st.UpsertTicket(ctx, store.UpsertTicketParams{
		ID:         "tkt-plan-1",
		TenantID:   "acme",
		Source:     store.TicketSourceGitHubIssue,
		ExternalID: "acme/boop#1082",
		State:      store.TicketStateTriaged,
		Title:      "Enforce SSO callback state",
		Body:       "Validate CSRF state parameter in callback.",
		Owner:      "acme",
		Repo:       "boop",
	})
	if err != nil {
		t.Fatalf("seed ticket: %v", err)
	}
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: planningRunID, TenantID: "acme", Owner: "acme", Repo: "boop",
		Facet: store.ProfilePlanning, AnchorType: string(store.AnchorTypeTicket), AnchorRef: ticket.ID,
		Status: store.StatusRunning, StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed planning run: %v", err)
	}

	h := &Handler{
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
	mux.HandleFunc("POST /api/runs/{id}/plan", h.RecordPlan)
	mux.HandleFunc("GET /api/runs/{id}/plan", h.GetPlan)
	mux.HandleFunc("GET /api/tenants/{id}/goals/{goalId}/plan",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, h.TenantGoalPlanGet)))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return planAPIFixture{
		srv:            srv,
		st:             st,
		sessions:       sessions,
		goal:           goal,
		confirmedTheme: confirmedTheme,
		proposedTheme:  proposedTheme,
		ticket:         ticket,
	}
}

func TestBOOP572_PlanEndpointsEndToEndAndGuards(t *testing.T) {
	fx := newPlanAPIFixture(t)
	tok := attemptToken(t, planningRunID)
	acmeMember := sessionToken(t, fx.sessions, "acme", 777, store.RoleMember)
	betaMember := sessionToken(t, fx.sessions, "beta", 999, store.RoleMember)

	validPayload, _ := json.Marshal(map[string]any{
		"goal_id":             fx.goal.ID,
		"status":              "ready",
		"input_ticket_digest": fx.ticket.BodyDigest,
		"input_repo_ref":      "main",
		"input_repo_sha":      "0123456789abcdef0123456789abcdef01234567",
		"items": []map[string]any{
			{
				"theme_id":           fx.confirmedTheme.ID,
				"ticket_id":          fx.ticket.ID,
				"title":              "Enforce SAML callback state",
				"branch":             "boop/plan-sso-state",
				"scope":              "Verify state parameter with constant-time compare.",
				"definition_of_done": "Unit tests cover valid and mismatched state.",
				"state":              "planned",
			},
		},
		"proposed_themes": []map[string]any{
			{
				"title":       "Enterprise Compliance",
				"description": "Tenant-confirmable compliance work",
			},
		},
	})

	// 1. Missing runner token -> 401.
	req, _ := http.NewRequest(http.MethodPost, fx.srv.URL+"/api/runs/"+planningRunID+"/plan", bytes.NewReader(validPayload))
	res, err := fx.srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post unauth: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("post unauth status = %d, want 401", res.StatusCode)
	}

	// 2. Tenant GET before any plan exists -> 200 {"plan":null}.
	if code, _ := ticketAPI(t, fx.srv, "", http.MethodGet, "/api/tenants/acme/goals/"+fx.goal.ID+"/plan", ""); code != http.StatusUnauthorized {
		t.Fatalf("tenant goal plan unauth = %d, want 401", code)
	}
	if code, _ := ticketAPI(t, fx.srv, betaMember, http.MethodGet, "/api/tenants/acme/goals/"+fx.goal.ID+"/plan", ""); code != http.StatusForbidden {
		t.Fatalf("tenant goal plan non-member = %d, want 403", code)
	}
	if code, _ := ticketAPI(t, fx.srv, betaMember, http.MethodGet, "/api/tenants/beta/goals/"+fx.goal.ID+"/plan", ""); code != http.StatusNotFound {
		t.Fatalf("tenant goal plan cross-tenant goal = %d, want 404", code)
	}
	code, emptyBody := ticketAPI(t, fx.srv, acmeMember, http.MethodGet, "/api/tenants/acme/goals/"+fx.goal.ID+"/plan", "")
	if code != http.StatusOK {
		t.Fatalf("fresh goal plan status = %d, want 200; body=%s", code, emptyBody)
	}
	if strings.TrimSpace(emptyBody) != `{"plan":null}` {
		t.Fatalf("fresh goal plan body = %s, want {\"plan\":null}", emptyBody)
	}

	// 3. Runner GET before any plan exists -> 404.
	getReq, _ := http.NewRequest(http.MethodGet, fx.srv.URL+"/api/runs/"+planningRunID+"/plan", nil)
	getReq.Header.Set("X-BOOP-Runner-Token", tok)
	getRes, err := fx.srv.Client().Do(getReq)
	if err != nil {
		t.Fatalf("get missing plan: %v", err)
	}
	getRes.Body.Close()
	if getRes.StatusCode != http.StatusNotFound {
		t.Fatalf("get missing plan = %d, want 404", getRes.StatusCode)
	}

	// 4. Oversized payload (> 64 KiB) -> 413.
	huge := []byte(`{"goal_id":"` + fx.goal.ID + `","input_repo_ref":"` + strings.Repeat("a", planMaxBodyBytes+128) + `"}`)
	req, _ = http.NewRequest(http.MethodPost, fx.srv.URL+"/api/runs/"+planningRunID+"/plan", bytes.NewReader(huge))
	req.Header.Set("X-BOOP-Runner-Token", tok)
	res, err = fx.srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post oversized: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized status = %d, want 413", res.StatusCode)
	}

	// 5. Validation failures -> 400 (missing theme, unconfirmed theme, missing scope/DoD).
	badPayloads := []map[string]any{
		{
			"goal_id": fx.goal.ID,
			"items": []map[string]any{
				{
					"theme_id": "", "ticket_id": fx.ticket.ID, "title": "No theme",
					"scope": "Scope", "definition_of_done": "DoD",
				},
			},
		},
		{
			"goal_id": fx.goal.ID,
			"items": []map[string]any{
				{
					"theme_id": fx.proposedTheme.ID, "ticket_id": fx.ticket.ID, "title": "Unconfirmed theme",
					"scope": "Scope", "definition_of_done": "DoD",
				},
			},
		},
		{
			"goal_id": fx.goal.ID,
			"items": []map[string]any{
				{
					"theme_id": fx.confirmedTheme.ID, "ticket_id": fx.ticket.ID, "title": "Missing scope",
					"scope": "   ", "definition_of_done": "DoD",
				},
			},
		},
		{
			"goal_id": fx.goal.ID,
			"items": []map[string]any{
				{
					"theme_id": fx.confirmedTheme.ID, "ticket_id": fx.ticket.ID, "title": "Missing DoD",
					"scope": "Scope", "definition_of_done": "",
				},
			},
		},
	}
	for i, bad := range badPayloads {
		raw, _ := json.Marshal(bad)
		req, _ = http.NewRequest(http.MethodPost, fx.srv.URL+"/api/runs/"+planningRunID+"/plan", bytes.NewReader(raw))
		req.Header.Set("X-BOOP-Runner-Token", tok)
		res, err = fx.srv.Client().Do(req)
		if err != nil {
			t.Fatalf("bad payload %d: %v", i, err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusBadRequest {
			t.Errorf("bad payload %d status = %d, want 400", i, res.StatusCode)
		}
	}

	// 6. Unknown goal or unknown ticket -> 404.
	for name, payload := range map[string]map[string]any{
		"unknown goal": {
			"goal_id": "goal-missing",
			"items": []map[string]any{
				{
					"theme_id": fx.confirmedTheme.ID, "ticket_id": fx.ticket.ID,
					"title": "X", "scope": "S", "definition_of_done": "D",
				},
			},
		},
		"unknown ticket": {
			"goal_id": fx.goal.ID,
			"items": []map[string]any{
				{
					"theme_id": fx.confirmedTheme.ID, "ticket_id": "tkt-missing",
					"title": "X", "scope": "S", "definition_of_done": "D",
				},
			},
		},
	} {
		raw, _ := json.Marshal(payload)
		req, _ = http.NewRequest(http.MethodPost, fx.srv.URL+"/api/runs/"+planningRunID+"/plan", bytes.NewReader(raw))
		req.Header.Set("X-BOOP-Runner-Token", tok)
		res, err = fx.srv.Client().Do(req)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusNotFound {
			t.Errorf("%s status = %d, want 404", name, res.StatusCode)
		}
	}

	// 7. Non-planning runs (review, triage) with valid job tokens -> 403.
	now := time.Now().UTC()
	for _, facet := range []string{store.ProfileReview, store.ProfileTriage} {
		runID := "boop-" + facet + "-acme-boop-1234567890"
		if _, err := fx.st.UpsertRun(context.Background(), store.Run{
			ID: runID, TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 1,
			Facet: facet, CommitSHA: "abcdef1", Status: store.StatusRunning,
			StartedAt: now, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatalf("seed %s run: %v", facet, err)
		}
		otherTok := attemptToken(t, runID)
		req, _ = http.NewRequest(http.MethodPost, fx.srv.URL+"/api/runs/"+runID+"/plan", bytes.NewReader(validPayload))
		req.Header.Set("X-BOOP-Runner-Token", otherTok)
		res, err = fx.srv.Client().Do(req)
		if err != nil {
			t.Fatalf("post from %s: %v", facet, err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Errorf("post from %s status = %d, want 403", facet, res.StatusCode)
		}
	}

	// 8. Valid POST from planning run -> 200 and readable from both runner GET and tenant GET.
	req, _ = http.NewRequest(http.MethodPost, fx.srv.URL+"/api/runs/"+planningRunID+"/plan", bytes.NewReader(validPayload))
	req.Header.Set("X-BOOP-Runner-Token", tok)
	res, err = fx.srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post valid: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(res.Body)
		t.Fatalf("post valid status = %d, want 200; body=%s", res.StatusCode, string(raw))
	}
	var recorded struct {
		ID          string `json:"id"`
		GoalID      string `json:"goal_id"`
		RunID       string `json:"run_id"`
		ThemeGroups []struct {
			ThemeID string `json:"theme_id"`
			Title   string `json:"title"`
			Items   []any  `json:"items"`
		} `json:"theme_groups"`
		ProposedThemes []struct {
			ThemeID string `json:"theme_id"`
			Title   string `json:"title"`
		} `json:"proposed_themes"`
	}
	// BOOP-574 (round-1 F2): an unapproved plan's wire body OMITS
	// approved_at entirely (the field is optional, never null) —
	// asserted on raw bytes because decoding into a pointer cannot
	// distinguish absent from null.
	recordedBytes, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read recorded plan: %v", err)
	}
	recordedPlanRaw := string(recordedBytes)
	if strings.Contains(recordedPlanRaw, `"approved_at"`) {
		t.Fatalf("unapproved plan body carries approved_at key: %s", recordedPlanRaw)
	}
	if err := json.Unmarshal([]byte(recordedPlanRaw), &recorded); err != nil {
		t.Fatalf("decode recorded plan: %v", err)
	}
	if recorded.GoalID != fx.goal.ID || len(recorded.ThemeGroups) != 1 || recorded.ThemeGroups[0].ThemeID != fx.confirmedTheme.ID {
		t.Fatalf("recorded plan = %+v", recorded)
	}
	if len(recorded.ProposedThemes) != 1 || recorded.ProposedThemes[0].ThemeID == "" {
		t.Fatalf("proposed themes = %+v", recorded.ProposedThemes)
	}

	// Runner GET returns stored plan.
	getReq, _ = http.NewRequest(http.MethodGet, fx.srv.URL+"/api/runs/"+planningRunID+"/plan", nil)
	getReq.Header.Set("X-BOOP-Runner-Token", tok)
	getRes, err = fx.srv.Client().Do(getReq)
	if err != nil {
		t.Fatalf("get recorded plan: %v", err)
	}
	getRes.Body.Close()
	if getRes.StatusCode != http.StatusOK {
		t.Fatalf("get recorded plan status = %d, want 200", getRes.StatusCode)
	}

	// Tenant GET returns {"plan": {...}}.
	code, tenantPlanRaw := ticketAPI(t, fx.srv, acmeMember, http.MethodGet, "/api/tenants/acme/goals/"+fx.goal.ID+"/plan", "")
	if code != http.StatusOK {
		t.Fatalf("tenant goal plan status = %d, want 200; body=%s", code, tenantPlanRaw)
	}
	if strings.Contains(tenantPlanRaw, `"approved_at"`) {
		t.Fatalf("unapproved tenant plan body carries approved_at key: %s", tenantPlanRaw)
	}
	var tenantResp struct {
		Plan *struct {
			ID          string `json:"id"`
			ThemeGroups []struct {
				ThemeID string `json:"theme_id"`
			} `json:"theme_groups"`
		} `json:"plan"`
	}
	if err := json.Unmarshal([]byte(tenantPlanRaw), &tenantResp); err != nil {
		t.Fatalf("decode tenant plan: %v", err)
	}
	if tenantResp.Plan == nil || tenantResp.Plan.ID != recorded.ID || len(tenantResp.Plan.ThemeGroups) != 1 {
		t.Fatalf("tenant plan response = %+v", tenantResp)
	}

	// 9. Closed DB -> 500.
	if err := fx.st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	req, _ = http.NewRequest(http.MethodPost, fx.srv.URL+"/api/runs/"+planningRunID+"/plan", bytes.NewReader(validPayload))
	req.Header.Set("X-BOOP-Runner-Token", tok)
	res, err = fx.srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post closed DB: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusInternalServerError {
		t.Fatalf("closed DB status = %d, want 500", res.StatusCode)
	}
}

func TestBOOP572_PlanEndpointsDisabledStoreReturns503(t *testing.T) {
	h := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	for _, tc := range []struct {
		name   string
		method string
		path   string
		fn     http.HandlerFunc
	}{
		{"record plan", http.MethodPost, "/api/runs/r1/plan", h.RecordPlan},
		{"get plan", http.MethodGet, "/api/runs/r1/plan", h.GetPlan},
		{"tenant goal plan", http.MethodGet, "/api/tenants/acme/goals/g1/plan", h.TenantGoalPlanGet},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(tc.method, tc.path, nil)
		tc.fn(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Errorf("%s disabled store = %d, want 503", tc.name, rec.Code)
		}
	}
}
