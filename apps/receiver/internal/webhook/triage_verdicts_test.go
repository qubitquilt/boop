package webhook

// BOOP-571 (#1081): HTTP handler tests for POST/GET /api/runs/{id}/triage-verdict
// and triage_verdict projection on tenant ticket list/detail endpoints.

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

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

const triageVerdictRunID = "boop-triage-acme-boop-9999999999"

func newTriageVerdictFixture(t *testing.T) (*httptest.Server, *store.Store, *auth.SessionManager, store.Ticket) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()

	for _, id := range []string{"acme", "beta"} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{ID: id, DisplayName: id, Plan: store.PlanSolo}); err != nil {
			t.Fatalf("seed tenant %s: %v", id, err)
		}
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob",
	}); err != nil {
		t.Fatalf("seed membership: %v", err)
	}
	tk, err := st.UpsertTicket(ctx, store.UpsertTicketParams{
		ID:         "tkt-triage-1",
		TenantID:   "acme",
		Source:     store.TicketSourceGitHubIssue,
		ExternalID: "acme/boop#571",
		State:      store.TicketStateNew,
		Title:      "Parser crashes on empty payload",
		Body:       "Repro: send empty body to /parse.",
		Owner:      "acme",
		Repo:       "boop",
	})
	if err != nil {
		t.Fatalf("seed ticket: %v", err)
	}
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: triageVerdictRunID, TenantID: "acme", Owner: "acme", Repo: "boop",
		Facet: store.ProfileTriage, AnchorType: string(store.AnchorTypeTicket), AnchorRef: tk.ID,
		Status: store.StatusRunning, StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed triage run: %v", err)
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
	mux.HandleFunc("POST /api/runs/{id}/triage-verdict", h.RecordTriageVerdict)
	mux.HandleFunc("GET /api/runs/{id}/triage-verdict", h.GetTriageVerdict)
	mux.HandleFunc("GET /api/tenants/{id}/tickets", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, h.TenantTicketsList)))
	mux.HandleFunc("GET /api/tenants/{id}/tickets/{ticketId}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, h.TenantTicketGet)))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st, sessions, tk
}

func TestBOOP571_TriageVerdictEndpointAndTenantTicketProjection(t *testing.T) {
	srv, st, sessions, tk := newTriageVerdictFixture(t)
	tok := attemptToken(t, triageVerdictRunID)

	// Missing token -> 401.
	payload, _ := json.Marshal(map[string]any{
		"ticket_id":     tk.ID,
		"outcome":       "triaged",
		"reproducible":  true,
		"is_bug":        true,
		"is_actionable": true,
		"reason":        "Confirmed crash on empty payload in parser.go.",
		"evidence":      []string{"parser.go:42", "repro steps verified"},
		"next_profile":  "planning",
	})
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+triageVerdictRunID+"/triage-verdict", bytes.NewReader(payload))
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post without token: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status without token = %d, want 401", res.StatusCode)
	}

	// GET before verdict -> 404.
	getReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/runs/"+triageVerdictRunID+"/triage-verdict", nil)
	getReq.Header.Set("X-BOOP-Runner-Token", tok)
	getRes, err := srv.Client().Do(getReq)
	if err != nil {
		t.Fatalf("get missing: %v", err)
	}
	getRes.Body.Close()
	if getRes.StatusCode != http.StatusNotFound {
		t.Fatalf("get missing status = %d, want 404", getRes.StatusCode)
	}

	// Valid POST -> 200, persists verdict and transitions ticket to triaged.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+triageVerdictRunID+"/triage-verdict", bytes.NewReader(payload))
	req.Header.Set("X-BOOP-Runner-Token", tok)
	res, err = srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post valid: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(res.Body)
		t.Fatalf("post valid status = %d, want 200; body=%s", res.StatusCode, string(body))
	}
	var recorded struct {
		ID           string   `json:"id"`
		TicketID     string   `json:"ticket_id"`
		RunID        string   `json:"run_id"`
		Outcome      string   `json:"outcome"`
		Reproducible bool     `json:"reproducible"`
		IsBug        bool     `json:"is_bug"`
		IsActionable bool     `json:"is_actionable"`
		Reason       string   `json:"reason"`
		Evidence     []string `json:"evidence"`
		NextProfile  string   `json:"next_profile"`
	}
	if err := json.NewDecoder(res.Body).Decode(&recorded); err != nil {
		t.Fatalf("decode recorded: %v", err)
	}
	if recorded.Outcome != "triaged" || !recorded.Reproducible || !recorded.IsBug || !recorded.IsActionable || recorded.NextProfile != "planning" {
		t.Fatalf("recorded = %+v", recorded)
	}

	// GET /api/runs/{id}/triage-verdict returns the recorded verdict.
	getReq, _ = http.NewRequest(http.MethodGet, srv.URL+"/api/runs/"+triageVerdictRunID+"/triage-verdict", nil)
	getReq.Header.Set("X-BOOP-Runner-Token", tok)
	getRes, err = srv.Client().Do(getReq)
	if err != nil {
		t.Fatalf("get recorded: %v", err)
	}
	defer getRes.Body.Close()
	if getRes.StatusCode != http.StatusOK {
		t.Fatalf("get recorded status = %d, want 200", getRes.StatusCode)
	}

	// Tenant ticket detail & list endpoints expose triage_verdict and state=triaged.
	memberTok := sessionToken(t, sessions, "acme", 777, store.RoleMember)
	code, detailRaw := ticketAPI(t, srv, memberTok, http.MethodGet, "/api/tenants/acme/tickets/"+tk.ID, "")
	if code != http.StatusOK {
		t.Fatalf("tenant ticket detail status = %d, want 200; body=%s", code, detailRaw)
	}
	var detail struct {
		Ticket struct {
			State         string `json:"state"`
			TriageVerdict *struct {
				Outcome      string   `json:"outcome"`
				Reproducible bool     `json:"reproducible"`
				IsBug        bool     `json:"is_bug"`
				IsActionable bool     `json:"is_actionable"`
				Reason       string   `json:"reason"`
				Evidence     []string `json:"evidence"`
			} `json:"triage_verdict"`
		} `json:"ticket"`
		TriageVerdict *struct {
			Outcome string `json:"outcome"`
		} `json:"triage_verdict"`
	}
	if err := json.Unmarshal([]byte(detailRaw), &detail); err != nil {
		t.Fatalf("decode detail: %v", err)
	}
	if detail.Ticket.State != "triaged" {
		t.Errorf("ticket.state = %q, want triaged", detail.Ticket.State)
	}
	if detail.Ticket.TriageVerdict == nil || detail.Ticket.TriageVerdict.Outcome != "triaged" || !detail.Ticket.TriageVerdict.IsActionable {
		t.Fatalf("ticket.triage_verdict = %+v", detail.Ticket.TriageVerdict)
	}
	if detail.TriageVerdict == nil || detail.TriageVerdict.Outcome != "triaged" {
		t.Fatalf("detail.triage_verdict = %+v", detail.TriageVerdict)
	}

	code, listRaw := ticketAPI(t, srv, memberTok, http.MethodGet, "/api/tenants/acme/tickets", "")
	if code != http.StatusOK {
		t.Fatalf("tenant tickets list status = %d, want 200; body=%s", code, listRaw)
	}
	var listResp struct {
		Tickets []struct {
			ID            string `json:"id"`
			State         string `json:"state"`
			TriageVerdict *struct {
				Outcome string `json:"outcome"`
			} `json:"triage_verdict"`
		} `json:"tickets"`
	}
	if err := json.Unmarshal([]byte(listRaw), &listResp); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listResp.Tickets) != 1 || listResp.Tickets[0].TriageVerdict == nil || listResp.Tickets[0].TriageVerdict.Outcome != "triaged" {
		t.Fatalf("list tickets = %+v, want triage_verdict attached", listResp.Tickets)
	}

	// Unknown run -> 202 Accepted.
	const pendingRunID = "boop-triage-acme-boop-0000000000"
	pendingTok := attemptToken(t, pendingRunID)
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+pendingRunID+"/triage-verdict", bytes.NewReader(payload))
	req.Header.Set("X-BOOP-Runner-Token", pendingTok)
	res, err = srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post unknown run: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusAccepted {
		t.Fatalf("unknown run status = %d, want 202", res.StatusCode)
	}

	// Non-triage run (e.g. review) with its own valid job token -> 403 Forbidden
	// without writing a verdict or mutating the ticket.
	const reviewRunID = "boop-review-acme-boop-7777777777"
	untouchedTk, err := st.UpsertTicket(context.Background(), store.UpsertTicketParams{
		ID:         "tkt-untouched-by-review",
		TenantID:   "acme",
		Source:     store.TicketSourceGitHubIssue,
		ExternalID: "acme/boop#572",
		State:      store.TicketStateNew,
		Title:      "Untouched by review token",
		Body:       "Must not be mutated by review run.",
		Owner:      "acme",
		Repo:       "boop",
	})
	if err != nil {
		t.Fatalf("seed untouched ticket: %v", err)
	}
	now := time.Now().UTC()
	if _, err := st.UpsertRun(context.Background(), store.Run{
		ID: reviewRunID, TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 77,
		Facet: store.ProfileReview, CommitSHA: "abcdef1", Status: store.StatusRunning,
		StartedAt: now, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed review run: %v", err)
	}
	reviewTok := attemptToken(t, reviewRunID)
	reviewPayload, _ := json.Marshal(map[string]any{
		"ticket_id":     untouchedTk.ID,
		"outcome":       "triaged",
		"reproducible":  true,
		"is_bug":        true,
		"is_actionable": true,
		"reason":        "review run should be forbidden from recording triage verdicts",
	})
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+reviewRunID+"/triage-verdict", bytes.NewReader(reviewPayload))
	req.Header.Set("X-BOOP-Runner-Token", reviewTok)
	res, err = srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post with review run token: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("review run token status = %d, want 403", res.StatusCode)
	}
	afterForbidden, err := st.GetTicket(context.Background(), "acme", untouchedTk.ID)
	if err != nil {
		t.Fatalf("get untouched ticket: %v", err)
	}
	if afterForbidden.State != store.TicketStateNew {
		t.Errorf("ticket state mutated on 403: got %q, want %q", afterForbidden.State, store.TicketStateNew)
	}
	if _, err := st.GetLatestTriageVerdict(context.Background(), "acme", untouchedTk.ID); err != store.ErrUnknownTriageVerdict {
		t.Errorf("verdict written on 403: got err=%v, want ErrUnknownTriageVerdict", err)
	}

	// Unknown ticket -> 404.
	missingTkBody, _ := json.Marshal(map[string]any{
		"ticket_id": "no-such-ticket", "outcome": "triaged",
		"reproducible": true, "is_bug": true, "is_actionable": true, "reason": "ok",
	})
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+triageVerdictRunID+"/triage-verdict", bytes.NewReader(missingTkBody))
	req.Header.Set("X-BOOP-Runner-Token", tok)
	res, err = srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post missing ticket: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("missing ticket status = %d, want 404", res.StatusCode)
	}

	// Invalid payload (bad outcome, blank reason) -> 400.
	for _, bad := range []map[string]any{
		{"ticket_id": tk.ID, "outcome": "planned", "reproducible": true, "is_bug": true, "is_actionable": true, "reason": "x"},
		{"ticket_id": tk.ID, "outcome": "triaged", "reproducible": true, "is_bug": true, "is_actionable": true, "reason": "   "},
	} {
		b, _ := json.Marshal(bad)
		req, _ = http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+triageVerdictRunID+"/triage-verdict", bytes.NewReader(b))
		req.Header.Set("X-BOOP-Runner-Token", tok)
		res, err = srv.Client().Do(req)
		if err != nil {
			t.Fatalf("post bad payload: %v", err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusBadRequest {
			t.Errorf("bad payload %v status = %d, want 400", bad, res.StatusCode)
		}
	}

	// Closed DB -> 500.
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+triageVerdictRunID+"/triage-verdict", bytes.NewReader(payload))
	req.Header.Set("X-BOOP-Runner-Token", tok)
	res, err = srv.Client().Do(req)
	if err != nil {
		t.Fatalf("post closed store: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusInternalServerError {
		t.Fatalf("closed store status = %d, want 500", res.StatusCode)
	}
}
