package webhook

// BOOP-551 (#1061): tenant initiatives and goals API handler tests.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newGoalsAPIFixture(t *testing.T) (*httptest.Server, *auth.SessionManager, *store.Store) {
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
		{TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice"},
		{TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob"},
		{TenantID: "beta", UserID: 999, Role: store.RoleMember, GitHubLogin: "carol"},
	} {
		if _, err := st.UpsertMembership(ctx, m); err != nil {
			t.Fatalf("seed membership: %v", err)
		}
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
	mux.HandleFunc("GET /api/tenants/{id}/initiatives", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantInitiativesList)))
	mux.HandleFunc("POST /api/tenants/{id}/initiatives", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantInitiativeCreate)))
	mux.HandleFunc("GET /api/tenants/{id}/initiatives/{initiativeId}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantInitiativeGet)))
	mux.HandleFunc("PATCH /api/tenants/{id}/initiatives/{initiativeId}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantInitiativeUpdate)))
	mux.HandleFunc("GET /api/tenants/{id}/goals", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantGoalsList)))
	mux.HandleFunc("POST /api/tenants/{id}/goals", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantGoalCreate)))
	mux.HandleFunc("GET /api/tenants/{id}/goals/{goalId}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantGoalGet)))
	mux.HandleFunc("PATCH /api/tenants/{id}/goals/{goalId}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantGoalUpdate)))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, sessions, st
}

func TestBOOP551_GoalsAndInitiativesAuthAndRBAC(t *testing.T) {
	srv, sessions, _ := newGoalsAPIFixture(t)

	// Unauthenticated -> 401 on all 8 endpoints.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/tenants/acme/initiatives", ""},
		{http.MethodPost, "/api/tenants/acme/initiatives", `{"title":"Platform"}`},
		{http.MethodGet, "/api/tenants/acme/initiatives/i-1", ""},
		{http.MethodPatch, "/api/tenants/acme/initiatives/i-1", `{"title":"Renamed"}`},
		{http.MethodGet, "/api/tenants/acme/goals", ""},
		{http.MethodPost, "/api/tenants/acme/goals", `{"title":"SSO"}`},
		{http.MethodGet, "/api/tenants/acme/goals/g-1", ""},
		{http.MethodPatch, "/api/tenants/acme/goals/g-1", `{"title":"SSO v2"}`},
	} {
		code, _ := ticketAPI(t, srv, "", tc.method, tc.path, tc.body)
		if code != http.StatusUnauthorized {
			t.Errorf("unauth %s %s = %d, want 401", tc.method, tc.path, code)
		}
	}

	// Non-member (beta user hitting acme) -> 403 on all 8 endpoints.
	betaTok := sessionToken(t, sessions, "beta", 999, store.RoleMember)
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/tenants/acme/initiatives", ""},
		{http.MethodPost, "/api/tenants/acme/initiatives", `{"title":"Platform"}`},
		{http.MethodGet, "/api/tenants/acme/initiatives/i-1", ""},
		{http.MethodPatch, "/api/tenants/acme/initiatives/i-1", `{"title":"Renamed"}`},
		{http.MethodGet, "/api/tenants/acme/goals", ""},
		{http.MethodPost, "/api/tenants/acme/goals", `{"title":"SSO"}`},
		{http.MethodGet, "/api/tenants/acme/goals/g-1", ""},
		{http.MethodPatch, "/api/tenants/acme/goals/g-1", `{"title":"SSO v2"}`},
	} {
		code, _ := ticketAPI(t, srv, betaTok, tc.method, tc.path, tc.body)
		if code != http.StatusForbidden {
			t.Errorf("non-member %s %s = %d, want 403", tc.method, tc.path, code)
		}
	}
}

func TestBOOP551_InitiativesLifecycleValidationAndCrossTenant(t *testing.T) {
	srv, sessions, _ := newGoalsAPIFixture(t)
	acmeTok := sessionToken(t, sessions, "acme", 777, store.RoleMember)
	betaTok := sessionToken(t, sessions, "beta", 999, store.RoleMember)

	// Empty title -> 400 {field, message}
	code, body := ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/initiatives", `{"title":"  "}`)
	if code != http.StatusBadRequest {
		t.Fatalf("empty title = %d, want 400; body=%s", code, body)
	}
	var errBody struct {
		Field   string `json:"field"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal([]byte(body), &errBody); err != nil || errBody.Field != "title" {
		t.Fatalf("empty title errBody = %+v (err=%v), want field=title", errBody, err)
	}

	// Create top-level initiative -> 201
	code, body = ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/initiatives", `{"title":"Acme Platform","description":"Core foundation"}`)
	if code != http.StatusCreated {
		t.Fatalf("create parent = %d, want 201; body=%s", code, body)
	}
	var parent struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(body), &parent); err != nil || parent.ID == "" {
		t.Fatalf("decode parent: %v body=%s", err, body)
	}

	// Create child initiative -> 201
	code, body = ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/initiatives", `{"title":"Auth","parent_id":"`+parent.ID+`"}`)
	if code != http.StatusCreated {
		t.Fatalf("create child = %d, want 201; body=%s", code, body)
	}
	var child struct {
		ID       string  `json:"id"`
		ParentID *string `json:"parent_id"`
	}
	if err := json.Unmarshal([]byte(body), &child); err != nil || child.ParentID == nil || *child.ParentID != parent.ID {
		t.Fatalf("decode child: %v body=%s", err, body)
	}

	// 3rd-level nesting -> 400 naming parent_id and nesting
	code, body = ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/initiatives", `{"title":"Grandchild","parent_id":"`+child.ID+`"}`)
	if code != http.StatusBadRequest {
		t.Fatalf("grandchild = %d, want 400; body=%s", code, body)
	}
	if !strings.Contains(body, `"field":"parent_id"`) || !strings.Contains(body, "one level of nesting") {
		t.Errorf("grandchild error body = %s", body)
	}

	// Cross-tenant GET and PATCH -> 404
	if code, _ := ticketAPI(t, srv, betaTok, http.MethodGet, "/api/tenants/beta/initiatives/"+parent.ID, ""); code != http.StatusNotFound {
		t.Errorf("cross-tenant GET initiative = %d, want 404", code)
	}
	if code, _ := ticketAPI(t, srv, betaTok, http.MethodPatch, "/api/tenants/beta/initiatives/"+parent.ID, `{"title":"Stolen"}`); code != http.StatusNotFound {
		t.Errorf("cross-tenant PATCH initiative = %d, want 404", code)
	}

	// GET single and list -> 200
	if code, _ := ticketAPI(t, srv, acmeTok, http.MethodGet, "/api/tenants/acme/initiatives/"+child.ID, ""); code != http.StatusOK {
		t.Errorf("GET child = %d, want 200", code)
	}
	code, body = ticketAPI(t, srv, acmeTok, http.MethodGet, "/api/tenants/acme/initiatives", "")
	if code != http.StatusOK || !strings.Contains(body, parent.ID) || !strings.Contains(body, child.ID) {
		t.Errorf("list initiatives = %d, body=%s", code, body)
	}

	// PATCH child to clear parent_id -> 200
	code, body = ticketAPI(t, srv, acmeTok, http.MethodPatch, "/api/tenants/acme/initiatives/"+child.ID, `{"title":"Auth & SSO","parent_id":""}`)
	if code != http.StatusOK {
		t.Fatalf("PATCH child = %d, want 200; body=%s", code, body)
	}
	if strings.Contains(body, `"parent_id"`) {
		t.Errorf("expected cleared parent_id to be omitted, body=%s", body)
	}
}

func TestBOOP551_GoalsLifecycleValidationAndCrossTenant(t *testing.T) {
	srv, sessions, _ := newGoalsAPIFixture(t)
	acmeTok := sessionToken(t, sessions, "acme", 777, store.RoleMember)
	betaTok := sessionToken(t, sessions, "beta", 999, store.RoleMember)

	// Validation rejections -> 400
	for _, tc := range []struct {
		name         string
		payload      string
		wantField    string
		wantContains string
	}{
		{
			name:         "empty title",
			payload:      `{"title":""}`,
			wantField:    "title",
			wantContains: "required",
		},
		{
			name:         "threshold below floor",
			payload:      `{"title":"Low bar","criteria":[{"dimension":"code-correctness","question":"Safe?","threshold":0.4}]}`,
			wantField:    "criteria",
			wantContains: "[0.5, 0.95]",
		},
		{
			name:         "threshold above ceiling",
			payload:      `{"title":"High bar","criteria":[{"dimension":"code-correctness","question":"Safe?","threshold":0.99}]}`,
			wantField:    "criteria",
			wantContains: "[0.5, 0.95]",
		},
		{
			name:         "duplicate dimension",
			payload:      `{"title":"Dup","criteria":[{"dimension":"ticket-completion","question":"Q1?"},{"dimension":"ticket-completion","question":"Q2?"}]}`,
			wantField:    "criteria",
			wantContains: "duplicate",
		},
		{
			name:         "unknown dimension",
			payload:      `{"title":"Bad dim","criteria":[{"dimension":"vibes","question":"Good?"}]}`,
			wantField:    "criteria",
			wantContains: "unknown criterion dimension",
		},
		{
			name:         "invalid state",
			payload:      `{"title":"Bad state","state":"completed"}`,
			wantField:    "state",
			wantContains: "abandoned",
		},
	} {
		code, body := ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/goals", tc.payload)
		if code != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400; body=%s", tc.name, code, body)
			continue
		}
		var errBody struct {
			Field   string `json:"field"`
			Message string `json:"message"`
		}
		if err := json.Unmarshal([]byte(body), &errBody); err != nil {
			t.Errorf("%s: invalid json err body %s", tc.name, body)
			continue
		}
		if errBody.Field != tc.wantField || !strings.Contains(errBody.Message, tc.wantContains) {
			t.Errorf("%s: got {field:%q, message:%q}, want field=%q containing %q",
				tc.name, errBody.Field, errBody.Message, tc.wantField, tc.wantContains)
		}
	}

	// Create goal with 0 criteria -> 201
	code, body := ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/goals", `{"title":"Zero criteria goal"}`)
	if code != http.StatusCreated {
		t.Fatalf("create 0-criteria goal = %d, want 201; body=%s", code, body)
	}
	var zeroGoal struct {
		ID       string `json:"id"`
		State    string `json:"state"`
		Criteria []any  `json:"criteria"`
	}
	if err := json.Unmarshal([]byte(body), &zeroGoal); err != nil {
		t.Fatalf("decode zeroGoal: %v", err)
	}
	if zeroGoal.State != "draft" || len(zeroGoal.Criteria) != 0 {
		t.Errorf("zeroGoal = %+v, want draft with 0 criteria", zeroGoal)
	}

	// Create goal with 2 criteria -> 201
	code, body = ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/goals", `{
		"title": "Support SSO login",
		"why": "Unlocks enterprise workspaces",
		"deadline": "2027-03-01T00:00:00Z",
		"criteria": [
			{"dimension":"ticket-completion","question":"Does it match the ticket?","threshold":0.8},
			{"dimension":"code-correctness","question":"Is it safe to merge?","threshold":0.95}
		]
	}`)
	if code != http.StatusCreated {
		t.Fatalf("create goal = %d, want 201; body=%s", code, body)
	}
	var goal struct {
		ID       string `json:"id"`
		Criteria []struct {
			ID        string  `json:"id"`
			Dimension string  `json:"dimension"`
			Threshold float64 `json:"threshold"`
		} `json:"criteria"`
	}
	if err := json.Unmarshal([]byte(body), &goal); err != nil {
		t.Fatalf("decode goal: %v", err)
	}
	if len(goal.Criteria) != 2 || goal.Criteria[1].Threshold != 0.95 {
		t.Fatalf("created goal criteria = %+v", goal.Criteria)
	}

	// PATCH state to met and update criteria to empty -> 200
	code, body = ticketAPI(t, srv, acmeTok, http.MethodPatch, "/api/tenants/acme/goals/"+goal.ID, `{
		"state": "met",
		"clear_deadline": true,
		"criteria": []
	}`)
	if code != http.StatusOK {
		t.Fatalf("patch goal = %d, want 200; body=%s", code, body)
	}
	if !strings.Contains(body, `"state":"met"`) || !strings.Contains(body, `"criteria":[]`) {
		t.Errorf("patched goal body = %s", body)
	}

	// Cross-tenant GET & PATCH -> 404
	if code, _ := ticketAPI(t, srv, betaTok, http.MethodGet, "/api/tenants/beta/goals/"+goal.ID, ""); code != http.StatusNotFound {
		t.Errorf("cross-tenant GET goal = %d, want 404", code)
	}
	if code, _ := ticketAPI(t, srv, betaTok, http.MethodPatch, "/api/tenants/beta/goals/"+goal.ID, `{"state":"abandoned"}`); code != http.StatusNotFound {
		t.Errorf("cross-tenant PATCH goal = %d, want 404", code)
	}

	// List goals -> 200
	code, body = ticketAPI(t, srv, acmeTok, http.MethodGet, "/api/tenants/acme/goals", "")
	if code != http.StatusOK || !strings.Contains(body, goal.ID) || !strings.Contains(body, zeroGoal.ID) {
		t.Errorf("list goals = %d; body=%s", code, body)
	}
}

func TestBOOP551_GoalsAndInitiativesStoreErrorsAndDisabled(t *testing.T) {
	// Disabled store -> 503 on all 8 handlers.
	nilHandler := &Handler{
		cfg:    Config{JobTokenSecret: "test"},
		store:  nil,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	for _, tc := range []struct {
		name string
		fn   http.HandlerFunc
		req  *http.Request
	}{
		{"list initiatives", nilHandler.TenantInitiativesList, httptest.NewRequest(http.MethodGet, "/api/tenants/acme/initiatives", nil)},
		{"create initiative", nilHandler.TenantInitiativeCreate, httptest.NewRequest(http.MethodPost, "/api/tenants/acme/initiatives", strings.NewReader(`{"title":"x"}`))},
		{"get initiative", nilHandler.TenantInitiativeGet, httptest.NewRequest(http.MethodGet, "/api/tenants/acme/initiatives/i-1", nil)},
		{"update initiative", nilHandler.TenantInitiativeUpdate, httptest.NewRequest(http.MethodPatch, "/api/tenants/acme/initiatives/i-1", strings.NewReader(`{"title":"x"}`))},
		{"list goals", nilHandler.TenantGoalsList, httptest.NewRequest(http.MethodGet, "/api/tenants/acme/goals", nil)},
		{"create goal", nilHandler.TenantGoalCreate, httptest.NewRequest(http.MethodPost, "/api/tenants/acme/goals", strings.NewReader(`{"title":"x"}`))},
		{"get goal", nilHandler.TenantGoalGet, httptest.NewRequest(http.MethodGet, "/api/tenants/acme/goals/g-1", nil)},
		{"update goal", nilHandler.TenantGoalUpdate, httptest.NewRequest(http.MethodPatch, "/api/tenants/acme/goals/g-1", strings.NewReader(`{"title":"x"}`))},
	} {
		w := httptest.NewRecorder()
		tc.fn(w, tc.req)
		if w.Code != http.StatusServiceUnavailable {
			t.Errorf("nil store %s = %d, want 503", tc.name, w.Code)
		}
	}

	// Closed DB -> 500 on all 8 handlers.
	st := storetest.Open(t)
	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	for _, tc := range []struct {
		name   string
		fn     http.HandlerFunc
		method string
		path   string
		body   string
		key    string
		val    string
	}{
		{"list initiatives", wh.TenantInitiativesList, http.MethodGet, "/api/tenants/acme/initiatives", "", "", ""},
		{"create initiative", wh.TenantInitiativeCreate, http.MethodPost, "/api/tenants/acme/initiatives", `{"title":"x"}`, "", ""},
		{"get initiative", wh.TenantInitiativeGet, http.MethodGet, "/api/tenants/acme/initiatives/i-1", "", "initiativeId", "i-1"},
		{"update initiative", wh.TenantInitiativeUpdate, http.MethodPatch, "/api/tenants/acme/initiatives/i-1", `{"title":"x"}`, "initiativeId", "i-1"},
		{"list goals", wh.TenantGoalsList, http.MethodGet, "/api/tenants/acme/goals", "", "", ""},
		{"create goal", wh.TenantGoalCreate, http.MethodPost, "/api/tenants/acme/goals", `{"title":"x"}`, "", ""},
		{"get goal", wh.TenantGoalGet, http.MethodGet, "/api/tenants/acme/goals/g-1", "", "goalId", "g-1"},
		{"update goal", wh.TenantGoalUpdate, http.MethodPatch, "/api/tenants/acme/goals/g-1", `{"title":"x"}`, "goalId", "g-1"},
	} {
		var r io.Reader
		if tc.body != "" {
			r = strings.NewReader(tc.body)
		}
		req := httptest.NewRequest(tc.method, tc.path, r)
		req.SetPathValue("id", "acme")
		if tc.key != "" {
			req.SetPathValue(tc.key, tc.val)
		}
		w := httptest.NewRecorder()
		tc.fn(w, req)
		if w.Code != http.StatusInternalServerError {
			t.Errorf("closed DB %s = %d, want 500; body=%s", tc.name, w.Code, w.Body.String())
		}
	}
}
