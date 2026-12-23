package webhook

// BOOP-560 (#1070): first-class tickets — webhook intake and tenant API tests.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func issuesBodyWithContent(t *testing.T, owner, repo string, number int, action, title, body, htmlURL string, installationID int64) string {
	t.Helper()
	payload := map[string]any{
		"action": action,
		"issue": map[string]any{
			"number":   number,
			"title":    title,
			"body":     body,
			"html_url": htmlURL,
			"state":    "open",
			"labels":   []map[string]any{{"name": "bug"}},
		},
		"repository": map[string]any{
			"name":  repo,
			"owner": map[string]any{"login": owner},
		},
		"sender": map[string]any{
			"login": "alice",
			"id":    42,
		},
		"installation": map[string]any{
			"id": installationID,
		},
	}
	b, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal issues payload: %v", err)
	}
	return string(b)
}

func newTicketAPIFixture(t *testing.T) (*httptest.Server, *auth.SessionManager, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	for _, id := range []string{"acme", "beta"} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{ID: id, DisplayName: id, Plan: store.PlanSolo}); err != nil {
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
	mux.HandleFunc("GET /api/tenants/{id}/tickets", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantTicketsList)))
	mux.HandleFunc("GET /api/tenants/{id}/tickets/{ticketId}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantTicketGet)))
	mux.HandleFunc("POST /api/tenants/{id}/tickets/{ticketId}/adopt", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantTicketAdopt)))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, sessions, st
}

func ticketAPI(t *testing.T, srv *httptest.Server, tok, method, path, body string) (int, string) {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, srv.URL+path, reader)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if tok != "" {
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	return resp.StatusCode, string(out)
}

func TestBOOP560_IssuesWebhookDisabledProfileUpsertsTicketAndRedeliveryUpdates(t *testing.T) {
	st := storetest.Open(t)
	ctx := context.Background()
	if err := st.SeedRoutingRules(ctx, DefaultRoutingRules()); err != nil {
		t.Fatalf("seed routing rules: %v", err)
	}
	kube := fake.NewSimpleClientset()
	h, enq := newBOOP526Handler(t, st, kube, nil)
	seedBOOP526Tenant(t, st, "acme", 9950)
	// Disable issues routing for tenant "acme" to test the disabled-route
	// ticket intake path (state = not_run).
	if _, err := st.UpsertRoutingRule(ctx, store.RoutingRule{
		TenantID:    "acme",
		EventType:   eventIssues,
		ProfileName: store.ProfileTriage,
		Enabled:     false,
	}); err != nil {
		t.Fatalf("disable issues for acme: %v", err)
	}

	body1 := issuesBodyWithContent(
		t, "acme", "boop", 401, "opened",
		"Billing invoices are wrong",
		"First description of the invoice bug.",
		"https://github.com/acme/boop/issues/401",
		9950,
	)
	req1 := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body1))
	req1.SetPathValue("slug", "acme")
	req1.Header.Set("X-GitHub-Event", eventIssues)
	req1.Header.Set("X-GitHub-Delivery", "delivery-boop560-1")
	req1.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body1)))
	w1 := httptest.NewRecorder()
	h.HandleTenantWebhook(w1, req1)

	if w1.Code != http.StatusAccepted {
		t.Fatalf("first delivery status = %d, want 202; body = %s", w1.Code, w1.Body.String())
	}
	if enq.len() != 0 {
		t.Fatalf("enqueued = %d, want 0", enq.len())
	}

	tk1, err := st.GetTicketByExternalID(ctx, "acme", store.TicketSourceGitHubIssue, "acme/boop#401")
	if err != nil {
		t.Fatalf("GetTicketByExternalID: %v", err)
	}
	if tk1.State != store.TicketStateNotRun {
		t.Errorf("state = %q, want %q", tk1.State, store.TicketStateNotRun)
	}
	if tk1.Title != "Billing invoices are wrong" {
		t.Errorf("title = %q, want Billing invoices are wrong", tk1.Title)
	}
	if tk1.Body != "First description of the invoice bug." {
		t.Errorf("body = %q", tk1.Body)
	}
	if want := store.ComputeTicketBodyDigest("First description of the invoice bug."); tk1.BodyDigest != want {
		t.Errorf("body_digest = %q, want %q", tk1.BodyDigest, want)
	}
	if tk1.URL != "https://github.com/acme/boop/issues/401" || tk1.Owner != "acme" || tk1.Repo != "boop" || tk1.Number == nil || *tk1.Number != 401 {
		t.Errorf("repo metadata mismatch: url=%q owner=%q repo=%q number=%v", tk1.URL, tk1.Owner, tk1.Repo, tk1.Number)
	}
	if tk1.GoalID != nil {
		t.Errorf("expected unadopted ticket (goal_id nil), got %v", tk1.GoalID)
	}

	// Second delivery for the same issue (edited) updates in place with no duplicate.
	body2 := issuesBodyWithContent(
		t, "acme", "boop", 401, "edited",
		"Billing invoices are wrong (updated)",
		"Updated description with repro steps.",
		"https://github.com/acme/boop/issues/401",
		9950,
	)
	req2 := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body2))
	req2.SetPathValue("slug", "acme")
	req2.Header.Set("X-GitHub-Event", eventIssues)
	req2.Header.Set("X-GitHub-Delivery", "delivery-boop560-2")
	req2.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body2)))
	w2 := httptest.NewRecorder()
	h.HandleTenantWebhook(w2, req2)

	if w2.Code != http.StatusAccepted {
		t.Fatalf("second delivery status = %d, want 202; body = %s", w2.Code, w2.Body.String())
	}

	list, _, err := st.ListTickets(ctx, "acme", store.TicketFilter{}, "", 50)
	if err != nil {
		t.Fatalf("ListTickets: %v", err)
	}
	if len(list) != 1 {
		t.Fatalf("ticket count after redelivery = %d, want 1", len(list))
	}
	if list[0].ID != tk1.ID {
		t.Errorf("redelivery changed ticket id from %q to %q", tk1.ID, list[0].ID)
	}
	if list[0].Title != "Billing invoices are wrong (updated)" {
		t.Errorf("updated title = %q", list[0].Title)
	}
	if want := store.ComputeTicketBodyDigest("Updated description with repro steps."); list[0].BodyDigest != want {
		t.Errorf("updated body_digest = %q, want %q", list[0].BodyDigest, want)
	}

	// Advance ticket state to planned, then deliver an edited event: state must not regress.
	if _, err := st.DB().ExecContext(ctx, `UPDATE tickets SET state = $1 WHERE id = $2`, string(store.TicketStatePlanned), tk1.ID); err != nil {
		t.Fatalf("advance ticket state: %v", err)
	}
	body3 := issuesBodyWithContent(
		t, "acme", "boop", 401, "edited",
		"Billing invoices are wrong (v3)",
		"Third revision of the issue body.",
		"https://github.com/acme/boop/issues/401",
		9950,
	)
	req3 := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body3))
	req3.SetPathValue("slug", "acme")
	req3.Header.Set("X-GitHub-Event", eventIssues)
	req3.Header.Set("X-GitHub-Delivery", "delivery-boop560-3")
	req3.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body3)))
	w3 := httptest.NewRecorder()
	h.HandleTenantWebhook(w3, req3)
	if w3.Code != http.StatusAccepted {
		t.Fatalf("third delivery status = %d, want 202; body = %s", w3.Code, w3.Body.String())
	}
	afterEdit, err := st.GetTicket(ctx, "acme", tk1.ID)
	if err != nil {
		t.Fatalf("GetTicket after edit: %v", err)
	}
	if afterEdit.State != store.TicketStatePlanned {
		t.Errorf("state regressed on edited webhook: got %q, want %q", afterEdit.State, store.TicketStatePlanned)
	}

	// Deliver action=closed: ticket transitions to closed.
	body4 := issuesBodyWithContent(
		t, "acme", "boop", 401, "closed",
		"Billing invoices are wrong (v3)",
		"Third revision of the issue body.",
		"https://github.com/acme/boop/issues/401",
		9950,
	)
	req4 := httptest.NewRequest(http.MethodPost, "/webhook/acme", strings.NewReader(body4))
	req4.SetPathValue("slug", "acme")
	req4.Header.Set("X-GitHub-Event", eventIssues)
	req4.Header.Set("X-GitHub-Delivery", "delivery-boop560-4")
	req4.Header.Set("X-Hub-Signature-256", signTestWebhook("test-secret", []byte(body4)))
	w4 := httptest.NewRecorder()
	h.HandleTenantWebhook(w4, req4)
	if w4.Code != http.StatusAccepted {
		t.Fatalf("closed delivery status = %d, want 202; body = %s", w4.Code, w4.Body.String())
	}
	afterClose, err := st.GetTicket(ctx, "acme", tk1.ID)
	if err != nil {
		t.Fatalf("GetTicket after close: %v", err)
	}
	if afterClose.State != store.TicketStateClosed {
		t.Errorf("state after closed webhook = %q, want %q", afterClose.State, store.TicketStateClosed)
	}
}

func TestBOOP560_TicketEndpointsAuthAndRBAC(t *testing.T) {
	srv, sessions, st := newTicketAPIFixture(t)
	ctx := context.Background()

	tk, err := st.UpsertTicket(ctx, store.UpsertTicketParams{
		TenantID:   "acme",
		Source:     store.TicketSourceGitHubIssue,
		ExternalID: "acme/boop#10",
		State:      store.TicketStateNotRun,
		Title:      "RBAC check",
		Body:       "body",
	})
	if err != nil {
		t.Fatalf("seed ticket: %v", err)
	}

	// Unauthenticated -> 401.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/tenants/acme/tickets", ""},
		{http.MethodGet, "/api/tenants/acme/tickets/" + tk.ID, ""},
		{http.MethodPost, "/api/tenants/acme/tickets/" + tk.ID + "/adopt", `{"goal_id":"g-1"}`},
	} {
		code, _ := ticketAPI(t, srv, "", tc.method, tc.path, tc.body)
		if code != http.StatusUnauthorized {
			t.Errorf("unauth %s %s = %d, want 401", tc.method, tc.path, code)
		}
	}

	// Non-member (carol is a member of beta, not acme) -> 403.
	betaTok := sessionToken(t, sessions, "beta", 999, store.RoleMember)
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/tenants/acme/tickets", ""},
		{http.MethodGet, "/api/tenants/acme/tickets/" + tk.ID, ""},
		{http.MethodPost, "/api/tenants/acme/tickets/" + tk.ID + "/adopt", `{"goal_id":"g-1"}`},
	} {
		code, _ := ticketAPI(t, srv, betaTok, tc.method, tc.path, tc.body)
		if code != http.StatusForbidden {
			t.Errorf("non-member %s %s = %d, want 403", tc.method, tc.path, code)
		}
	}

	// Member of acme -> 200 on list, get, adopt.
	memberTok := sessionToken(t, sessions, "acme", 777, store.RoleMember)
	if code, body := ticketAPI(t, srv, memberTok, http.MethodGet, "/api/tenants/acme/tickets", ""); code != http.StatusOK {
		t.Fatalf("member list = %d, want 200; body=%s", code, body)
	}
	if code, body := ticketAPI(t, srv, memberTok, http.MethodGet, "/api/tenants/acme/tickets/"+tk.ID, ""); code != http.StatusOK {
		t.Fatalf("member get = %d, want 200; body=%s", code, body)
	}
	if code, body := ticketAPI(t, srv, memberTok, http.MethodPost, "/api/tenants/acme/tickets/"+tk.ID+"/adopt", `{"goal_id":"goal-1"}`); code != http.StatusOK {
		t.Fatalf("member adopt = %d, want 200; body=%s", code, body)
	}
}

func TestBOOP560_TicketListFiltersPaginationAndValidation(t *testing.T) {
	srv, sessions, st := newTicketAPIFixture(t)
	ctx := context.Background()
	tok := sessionToken(t, sessions, "acme", 777, store.RoleMember)

	base := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC).Truncate(time.Microsecond)
	for _, tk := range []store.UpsertTicketParams{
		{ID: "tk-1", TenantID: "acme", Source: store.TicketSourceGitHubIssue, ExternalID: "acme/r#1", State: store.TicketStateNotRun, Title: "Not adopted", Body: "b1", CreatedAt: base, UpdatedAt: base},
		{ID: "tk-2", TenantID: "acme", Source: store.TicketSourceLinearIssue, ExternalID: "LIN-2", State: store.TicketStateTriaged, Title: "Adopted", Body: "b2", CreatedAt: base.Add(time.Minute), UpdatedAt: base.Add(time.Minute)},
		{ID: "tk-3", TenantID: "acme", Source: store.TicketSourceAuthored, ExternalID: "auth-3", State: store.TicketStateNotRun, Title: "Also not adopted", Body: "b3", CreatedAt: base.Add(2 * time.Minute), UpdatedAt: base.Add(2 * time.Minute)},
	} {
		if _, err := st.UpsertTicket(ctx, tk); err != nil {
			t.Fatalf("seed %s: %v", tk.ID, err)
		}
	}
	if _, _, err := st.AdoptTicket(ctx, "acme", "tk-2", "goal-1", nil, "github:777"); err != nil {
		t.Fatalf("adopt tk-2: %v", err)
	}
	for i, id := range []string{"tk-1", "tk-2", "tk-3"} {
		if _, err := st.DB().ExecContext(ctx, `UPDATE tickets SET updated_at = $1 WHERE id = $2`, base.Add(time.Duration(i)*time.Minute), id); err != nil {
			t.Fatalf("stamp updated_at %s: %v", id, err)
		}
	}

	// "Not adopted" filter: adopted=false.
	code, body := ticketAPI(t, srv, tok, http.MethodGet, "/api/tenants/acme/tickets?adopted=false", "")
	if code != http.StatusOK {
		t.Fatalf("adopted=false status = %d, want 200; body=%s", code, body)
	}
	var listResp struct {
		Tickets    []struct{ ID string `json:"id"` } `json:"tickets"`
		NextCursor string                            `json:"next_cursor"`
	}
	if err := json.Unmarshal([]byte(body), &listResp); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listResp.Tickets) != 2 || listResp.Tickets[0].ID != "tk-3" || listResp.Tickets[1].ID != "tk-1" {
		t.Fatalf("adopted=false tickets = %+v, want [tk-3, tk-1]", listResp.Tickets)
	}

	// Pagination: limit=2 then cursor.
	code, body = ticketAPI(t, srv, tok, http.MethodGet, "/api/tenants/acme/tickets?limit=2", "")
	if code != http.StatusOK {
		t.Fatalf("page1 status = %d, want 200", code)
	}
	listResp.Tickets = nil
	listResp.NextCursor = ""
	if err := json.Unmarshal([]byte(body), &listResp); err != nil {
		t.Fatalf("decode page1: %v", err)
	}
	if len(listResp.Tickets) != 2 || listResp.NextCursor == "" {
		t.Fatalf("page1 = %+v, want 2 tickets + next_cursor", listResp)
	}
	code, body = ticketAPI(t, srv, tok, http.MethodGet, "/api/tenants/acme/tickets?limit=2&cursor="+listResp.NextCursor, "")
	if code != http.StatusOK {
		t.Fatalf("page2 status = %d, want 200; body=%s", code, body)
	}
	listResp.Tickets = nil
	listResp.NextCursor = ""
	if err := json.Unmarshal([]byte(body), &listResp); err != nil {
		t.Fatalf("decode page2: %v", err)
	}
	if len(listResp.Tickets) != 1 || listResp.Tickets[0].ID != "tk-1" || listResp.NextCursor != "" {
		t.Fatalf("page2 = %+v, want [tk-1] + empty cursor", listResp)
	}

	// Bad query params -> 400.
	for _, query := range []string{
		"adopted=maybe",
		"state=bogus",
		"source=jira",
		"limit=0",
		"limit=999",
		"limit=abc",
		"cursor=invalid-cursor",
	} {
		code, _ := ticketAPI(t, srv, tok, http.MethodGet, "/api/tenants/acme/tickets?"+query, "")
		if code != http.StatusBadRequest {
			t.Errorf("query %q status = %d, want 400", query, code)
		}
	}
}

func TestBOOP560_TicketDetailAdoptAndCrossTenantIsolation(t *testing.T) {
	srv, sessions, st := newTicketAPIFixture(t)
	ctx := context.Background()
	acmeTok := sessionToken(t, sessions, "acme", 777, store.RoleMember)

	acmeTk, err := st.UpsertTicket(ctx, store.UpsertTicketParams{
		TenantID:   "acme",
		Source:     store.TicketSourceGitHubIssue,
		ExternalID: "acme/boop#77",
		State:      store.TicketStateNotRun,
		Title:      "Acme ticket",
		Body:       "Acme body",
	})
	if err != nil {
		t.Fatalf("seed acme ticket: %v", err)
	}
	betaTk, err := st.UpsertTicket(ctx, store.UpsertTicketParams{
		TenantID:   "beta",
		Source:     store.TicketSourceGitHubIssue,
		ExternalID: "beta/boop#88",
		State:      store.TicketStateNotRun,
		Title:      "Beta ticket",
		Body:       "Beta body",
	})
	if err != nil {
		t.Fatalf("seed beta ticket: %v", err)
	}

	// Unknown and cross-tenant ticket IDs return 404 on GET and POST adopt.
	for _, id := range []string{"no-such-ticket", betaTk.ID} {
		if code, _ := ticketAPI(t, srv, acmeTok, http.MethodGet, "/api/tenants/acme/tickets/"+id, ""); code != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", id, code)
		}
		if code, _ := ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/tickets/"+id+"/adopt", `{"goal_id":"g-1"}`); code != http.StatusNotFound {
			t.Errorf("POST adopt %s = %d, want 404", id, code)
		}
	}

	// Invalid adopt bodies -> 400.
	for _, badBody := range []string{`{bad json`, `{}`, `{"goal_id":"   "}`} {
		if code, _ := ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/tickets/"+acmeTk.ID+"/adopt", badBody); code != http.StatusBadRequest {
			t.Errorf("adopt %q = %d, want 400", badBody, code)
		}
	}

	// Adopt twice and verify append-only history on GET detail.
	code, body := ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/tickets/"+acmeTk.ID+"/adopt", `{"goal_id":"goal-1","theme_id":"theme-1"}`)
	if code != http.StatusOK {
		t.Fatalf("adopt 1 status = %d, want 200; body=%s", code, body)
	}
	var adoptResp struct {
		Ticket struct {
			ID      string  `json:"id"`
			GoalID  *string `json:"goal_id"`
			ThemeID *string `json:"theme_id"`
		} `json:"ticket"`
		Adoption struct {
			GoalID    string  `json:"goal_id"`
			ThemeID   *string `json:"theme_id"`
			AdoptedBy string  `json:"adopted_by"`
		} `json:"adoption"`
	}
	if err := json.Unmarshal([]byte(body), &adoptResp); err != nil {
		t.Fatalf("decode adopt 1: %v", err)
	}
	if adoptResp.Ticket.GoalID == nil || *adoptResp.Ticket.GoalID != "goal-1" {
		t.Errorf("ticket.goal_id = %v, want goal-1", adoptResp.Ticket.GoalID)
	}
	if adoptResp.Adoption.AdoptedBy != "github:777" {
		t.Errorf("adoption.adopted_by = %q, want github:777", adoptResp.Adoption.AdoptedBy)
	}

	code, body = ticketAPI(t, srv, acmeTok, http.MethodPost, "/api/tenants/acme/tickets/"+acmeTk.ID+"/adopt", `{"goal_id":"goal-2"}`)
	if code != http.StatusOK {
		t.Fatalf("adopt 2 status = %d, want 200; body=%s", code, body)
	}

	code, body = ticketAPI(t, srv, acmeTok, http.MethodGet, "/api/tenants/acme/tickets/"+acmeTk.ID, "")
	if code != http.StatusOK {
		t.Fatalf("get detail status = %d, want 200; body=%s", code, body)
	}
	var detailResp struct {
		Ticket struct {
			GoalID *string `json:"goal_id"`
		} `json:"ticket"`
		Adoptions []struct {
			GoalID string `json:"goal_id"`
		} `json:"adoptions"`
	}
	if err := json.Unmarshal([]byte(body), &detailResp); err != nil {
		t.Fatalf("decode detail: %v", err)
	}
	if detailResp.Ticket.GoalID == nil || *detailResp.Ticket.GoalID != "goal-2" {
		t.Errorf("detail ticket.goal_id = %v, want goal-2", detailResp.Ticket.GoalID)
	}
	if len(detailResp.Adoptions) != 2 || detailResp.Adoptions[0].GoalID != "goal-2" || detailResp.Adoptions[1].GoalID != "goal-1" {
		t.Errorf("detail adoptions = %+v, want [goal-2, goal-1]", detailResp.Adoptions)
	}
}

func TestBOOP560_TicketEndpointsTransientDBErrorReturns500(t *testing.T) {
	st := storetest.Open(t)
	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
	// Close the DB to force transient store failures on all three handlers.
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}

	// List -> 500
	req := httptest.NewRequest(http.MethodGet, "/api/tenants/acme/tickets", nil)
	req.SetPathValue("id", "acme")
	w := httptest.NewRecorder()
	wh.TenantTicketsList(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Errorf("list on closed DB = %d, want 500", w.Code)
	}

	// Get -> 500
	req = httptest.NewRequest(http.MethodGet, "/api/tenants/acme/tickets/t-1", nil)
	req.SetPathValue("id", "acme")
	req.SetPathValue("ticketId", "t-1")
	w = httptest.NewRecorder()
	wh.TenantTicketGet(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Errorf("get on closed DB = %d, want 500", w.Code)
	}

	// Adopt -> 500
	req = httptest.NewRequest(http.MethodPost, "/api/tenants/acme/tickets/t-1/adopt", strings.NewReader(`{"goal_id":"g-1"}`))
	req.SetPathValue("id", "acme")
	req.SetPathValue("ticketId", "t-1")
	w = httptest.NewRecorder()
	wh.TenantTicketAdopt(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Errorf("adopt on closed DB = %d, want 500", w.Code)
	}
}
