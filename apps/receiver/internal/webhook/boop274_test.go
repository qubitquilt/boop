package webhook

// BOOP-31: the receiver-side tenant API endpoints
// end-to-end, composed exactly the way main.go wires
// them — RequireSession outermost, RequireTenantRole
// inside. The middleware-level matrix lives in
// internal/auth; these tests pin the HTTP surfaces the
// BOOP-31 exit criterion names.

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

	"golang.org/x/time/rate"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// newBOOP274Fixture wires the store + handler + auth
// middlewares the BOOP-31 surface needs. Two tenants
// are seeded (acme + other); a single run row per
// tenant; a PR row per tenant; a findings row on
// acme's run so the feedback endpoint can validate
// finding_pks. Actors:
//   - 4242  admin @ acme (PR author on acme/boop#1)
//   - 777   member @ acme
//   - 888   admin @ other
func newBOOP274Fixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	ctx := context.Background()
	for _, tc := range []struct{ id, name string }{
		{"acme", "Acme Corp"},
		{"other", "Other Inc"},
	} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{
			ID: tc.id, DisplayName: tc.name, Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"),
			StorageQuotaGB: 5,
		}); err != nil {
			t.Fatalf("seed tenant %s: %v", tc.id, err)
		}
	}
	for _, m := range []store.Membership{
		{TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice"},
		{TenantID: "acme", UserID: 777, Role: store.RoleMember, GitHubLogin: "bob"},
		{TenantID: "other", UserID: 888, Role: store.RoleAdmin, GitHubLogin: "carol"},
	} {
		if _, err := st.UpsertMembership(ctx, m); err != nil {
			t.Fatalf("seed membership: %v", err)
		}
	}
	now := clampToToday(time.Now().UTC())
	// Anchor each seeded timestamp individually: around
	// midnight a bare now-offset lands "yesterday", which
	// flakes the runs-today assertions downstream.
	run1At := clampToToday(now.Add(-time.Hour))
	run2At := clampToToday(now.Add(-30 * time.Minute))
	run3At := clampToToday(now.Add(-2 * time.Hour))
	for _, run := range []store.Run{
		{
			ID: "boop-acme-boop-1-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1,
			CommitSHA: "aaaaaaa", BaseRef: "main", ReviewNumber: 1,
			Reason: "pull_request.opened", InstallationID: 1,
			Status: store.StatusSucceeded, StartedAt: run1At,
			CreatedAt: run1At, TenantID: "acme",
		},
		{
			ID: "boop-acme-boop-2-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 2,
			CommitSHA: "bbbbbbbb", BaseRef: "main", ReviewNumber: 1,
			Reason: "pull_request.opened", InstallationID: 1,
			Status: store.StatusSucceeded, StartedAt: run2At,
			CreatedAt: run2At, TenantID: "acme",
		},
		{
			ID: "boop-other-repo-1-ccccccc", Owner: "other", Repo: "repo", PRNumber: 1,
			CommitSHA: "ccccccc", BaseRef: "main", ReviewNumber: 1,
			Reason: "pull_request.opened", InstallationID: 2,
			Status: store.StatusSucceeded, StartedAt: run3At,
			CreatedAt: run3At, TenantID: "other",
		},
	} {
		if _, err := st.UpsertRun(ctx, run); err != nil {
			t.Fatalf("seed run: %v", err)
		}
	}
	if _, err := st.UpsertPR(ctx, store.PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 1,
		HeadSHA: "aaaaaaa", Title: "Add the thing",
		State:        store.PRStateOpen,
		AuthorLogin:  "alice",
		AuthorUserID: 4242,
		LastSeenAt:   now.Add(-time.Hour),
	}); err != nil {
		t.Fatalf("seed acme pr: %v", err)
	}
	// BOOP-121: the fixture's UpsertRun auto-ensures the prs row
	// before this upsert lands, so UpsertPR hits its conflict
	// path — and triggered_by is deliberately insert-only there
	// (a re-seen PR must not lose its attribution). Production
	// stamps attribution through MarkPRTriggeredBy after the
	// run exists; the fixture follows the same mechanism.
	if err := st.MarkPRTriggeredBy(ctx, "acme", "acme", "boop", 1, 4242, "alice"); err != nil {
		t.Fatalf("seed acme pr triggered_by: %v", err)
	}
	if _, err := st.UpsertPR(ctx, store.PR{
		TenantID: "other", Owner: "other", Repo: "repo", PRNumber: 1,
		HeadSHA: "ccccccc", Title: "Other PR",
		State:        store.PRStateOpen,
		AuthorLogin:  "carol",
		AuthorUserID: 888,
		LastSeenAt:   now.Add(-2 * time.Hour),
	}); err != nil {
		t.Fatalf("seed other pr: %v", err)
	}
	if err := st.ReplaceFindings(ctx, "boop-acme-boop-1-aaaaaaa", []store.Finding{{
		ID:        "finding-1",
		RunID:     "boop-acme-boop-1-aaaaaaa",
		Lens:      "code-quality",
		Severity:  "info",
		Headline:  "Consider using a struct",
		Rationale: "Plain function takes 5 args.",
	}}); err != nil {
		t.Fatalf("seed finding on run 1: %v", err)
	}
	// A second finding on a different run within the
	// SAME tenant. The run-scoped finding-pk
	// validator must reject citing this pk from
	// run #1's feedback POST; the legacy global
	// validateFindingPKsExist would have accepted
	// it. Used by TestBOOP274_FindingPKsScopedToRun.
	if err := st.ReplaceFindings(ctx, "boop-acme-boop-2-bbbbbbb", []store.Finding{{
		ID:        "finding-2",
		RunID:     "boop-acme-boop-2-bbbbbbb",
		Lens:      "code-quality",
		Severity:  "info",
		Headline:  "Same struct advice",
		Rationale: "Other run, same lens.",
	}}); err != nil {
		t.Fatalf("seed finding on run 2: %v", err)
	}
	if _, err := st.RecordAuditEvent(ctx, store.AuditEvent{
		Action:   "tenant.config.patch",
		Actor:    "github:4242",
		TargetID: "boop-acme-boop-1-aaaaaaa",
		Details:  store.MarshalDetails(map[string]any{"field": "persona"}),
	}); err != nil {
		t.Fatalf("seed audit: %v", err)
	}

	wh := &Handler{
		cfg:                    Config{JobTokenSecret: "test-job-token-secret"},
		store:                  st,
		logger:                 slog.New(slog.NewJSONHandler(io.Discard, nil)),
		feedbackLimiters:       map[int64]*rate.Limiter{},
		onDemandReviewLimiters: map[string]*rate.Limiter{},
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
	mux.HandleFunc("GET /api/me", authH.RequireSession(authH.Me))
	mux.HandleFunc("GET /api/me/tenants", authH.RequireSession(authH.MeTenants))
	mux.HandleFunc("GET /api/tenants/{id}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantSummary)))
	mux.HandleFunc("GET /api/tenants/{id}/runs", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRuns)))
	mux.HandleFunc("GET /api/tenants/{id}/prs", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantPRs)))
	mux.HandleFunc("POST /api/tenants/{id}/prs/{owner}/{repo}/{number}/review",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantOnDemandReview)))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/artifacts",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantArtifacts)))
	mux.HandleFunc("POST /api/tenants/{id}/runs/{runID}/feedback",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantFeedback)))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/feedback", acceptJSON(
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantFeedbackList))))
	mux.HandleFunc("GET /api/tenants/{id}/reports/by-model",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantReportsByModel)))
	mux.HandleFunc("GET /api/tenants/{id}/reports/by-skill",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantReportsBySkill)))
	mux.HandleFunc("GET /api/tenants/{id}/reports/by-user",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantReportsByUser)))
	mux.HandleFunc("GET /api/tenants/{id}/reports/by-repo",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantReportsByRepo)))
	mux.HandleFunc("GET /api/tenants/{id}/audit",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantAudit)))
	mux.HandleFunc("GET /api/tenants/{id}/kpis",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantKPIs)))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func tokenFor(t *testing.T, sessions *auth.SessionManager, tenantID string, userID int64, role store.Role) string {
	t.Helper()
	tok, err := sessions.Mint(tenantID, userID, role)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	return tok
}

func issueGet(t *testing.T, srv *httptest.Server, tok, path string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, srv.URL+path, nil)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if tok != "" {
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
	}
	// Accept header so enforceJSONAccept middleware
	// (mirrored here as acceptJSON) does not 406 the
	// GET.
	req.Header.Set("Accept", "application/json")
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	return resp.StatusCode, string(body)
}

// acceptJSON is the test-file mirror of the
// enforceJSONAccept middleware in cmd/receiver/main.go.
// GETs without `Accept: application/json` (or a
// permissive `*/*` / empty header) are accepted.
func acceptJSON(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			accept := r.Header.Get("Accept")
			permissive := accept == "" || accept == "*/*" ||
				strings.Contains(accept, "application/json") ||
				strings.Contains(accept, "application/*")
			if !permissive {
				http.Error(w, "Accept: application/json required", http.StatusNotAcceptable)
				return
			}
		}
		next(w, r)
	}
}

func issuePost(t *testing.T, srv *httptest.Server, tok, path string, body any) (int, string) {
	t.Helper()
	var buf bytes.Buffer
	if err := json.NewEncoder(&buf).Encode(body); err != nil {
		t.Fatalf("encode: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, srv.URL+path, &buf)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if tok != "" {
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	rb, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	return resp.StatusCode, string(rb)
}

func TestBOOP274_TenantRunsFilters(t *testing.T) {
	srv, _ := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	admin := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)
	member := tokenFor(t, sessions, "acme", 777, store.RoleMember)

	t.Run("unfiltered returns the tenant's runs", func(t *testing.T) {
		code, body := issueGet(t, srv, member, "/api/tenants/acme/runs")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got ListRunsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 2 {
			t.Fatalf("runs = %d, want 2 (acme-only); body=%s", len(got.Runs), body)
		}
	})

	t.Run("mine filter narrows to the user's authored PRs", func(t *testing.T) {
		code, body := issueGet(t, srv, admin, "/api/tenants/acme/runs?mine=true")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200", code)
		}
		var got ListRunsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 1 {
			t.Errorf("admin mine = %d, want 1", len(got.Runs))
		}
		code, body = issueGet(t, srv, member, "/api/tenants/acme/runs?mine=true")
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 0 {
			t.Errorf("member (bob) mine = %d, want 0", len(got.Runs))
		}
	})

	t.Run("triggered_by filter narrows to runs the user asked for", func(t *testing.T) {
		code, body := issueGet(t, srv, admin, "/api/tenants/acme/runs?triggered_by=true")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200", code)
		}
		var got ListRunsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 1 {
			t.Errorf("admin triggered_by = %d, want 1", len(got.Runs))
		}
	})

	t.Run("from/to bounds the window", func(t *testing.T) {
		code, body := issueGet(t, srv, member, "/api/tenants/acme/runs?from=2030-01-01T00:00:00Z")
		if code != http.StatusOK {
			t.Fatalf("status = %d", code)
		}
		var got ListRunsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 0 {
			t.Errorf("future from = %d, want 0", len(got.Runs))
		}
		code, body = issueGet(t, srv, member, "/api/tenants/acme/runs?from=2020-01-01T00:00:00Z&to=2030-01-01T00:00:00Z")
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 2 {
			t.Errorf("broad from/to = %d, want 2", len(got.Runs))
		}
	})
}

func TestBOOP274_TenantFeedback(t *testing.T) {
	srv, st := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	admin := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)

	t.Run("happy path lands the row", func(t *testing.T) {
		code, body := issuePost(t, srv, admin, "/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/feedback", map[string]any{
			"rating":      4,
			"category":    "noisy",
			"comment":     "two findings were the same",
			"finding_pks": []int64{1},
		})
		if code != http.StatusCreated {
			t.Fatalf("status = %d, want 201; body=%s", code, body)
		}
		var got store.ReviewFeedback
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got.Rating != 4 || got.Category != store.FeedbackNoisy {
			t.Errorf("got = %+v", got)
		}
		events, _, err := st.ListAuditEventsForTenant(context.Background(), "acme", store.ListAuditEventsFilter{}, "", 10)
		if err != nil {
			t.Fatalf("audit: %v", err)
		}
		if len(events) == 0 || events[0].Action != "feedback.create" {
			t.Errorf("audit events = %+v, want feedback.create", events)
		}
	})

	t.Run("rating outside 1..5 returns 422", func(t *testing.T) {
		code, _ := issuePost(t, srv, admin, "/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/feedback", map[string]any{
			"rating":   7,
			"category": "noisy",
		})
		if code != http.StatusUnprocessableEntity {
			t.Errorf("status = %d, want 422", code)
		}
	})

	t.Run("unknown category returns 422", func(t *testing.T) {
		code, _ := issuePost(t, srv, admin, "/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/feedback", map[string]any{
			"rating":   3,
			"category": "unhelpful",
		})
		if code != http.StatusUnprocessableEntity {
			t.Errorf("status = %d, want 422", code)
		}
	})

	t.Run("unknown finding pk returns 422", func(t *testing.T) {
		code, body := issuePost(t, srv, admin, "/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/feedback", map[string]any{
			"rating":      3,
			"category":    "noisy",
			"finding_pks": []int64{9999},
		})
		if code != http.StatusUnprocessableEntity {
			t.Errorf("status = %d, want 422; body=%s", code, body)
		}
		if !strings.Contains(body, "pks") {
			t.Errorf("body should mention pks: %s", body)
		}
	})
}

func TestBOOP274_TenantPRs(t *testing.T) {
	srv, _ := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	member := tokenFor(t, sessions, "acme", 777, store.RoleMember)

	t.Run("returns the tenant's PRs", func(t *testing.T) {
		code, body := issueGet(t, srv, member, "/api/tenants/acme/prs")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got PRsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		// Two rows since BOOP-121: the webhook-shaped PR #1 with
		// facts, and the minimal row the runs FK's auto-ensure
		// created for PR #2 (a review ran on it, so the PR entity
		// exists even though no PR webhook ever carried its
		// facts — BOOP-122's GitHub fetch fills them in).
		if len(got.PRs) != 2 {
			t.Errorf("prs = %d, want 2; body=%s", len(got.PRs), body)
		}
		for _, pr := range got.PRs {
			if pr.PRNumber == 2 {
				if pr.HeadSHA != "" || pr.AuthorLogin != "" || pr.Title != "" {
					t.Errorf("auto-ensured pr 2 should carry no facts: %+v", pr)
				}
			}
		}
	})

	t.Run("mine narrows the feed", func(t *testing.T) {
		code, body := issueGet(t, srv, tokenFor(t, sessions, "acme", 4242, store.RoleAdmin), "/api/tenants/acme/prs?mine=true")
		if code != http.StatusOK {
			t.Fatalf("status = %d", code)
		}
		var got PRsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.PRs) != 1 {
			t.Errorf("admin mine = %d, want 1", len(got.PRs))
		}
		code, body = issueGet(t, srv, member, "/api/tenants/acme/prs?mine=true")
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.PRs) != 0 {
			t.Errorf("bob mine = %d, want 0", len(got.PRs))
		}
	})

	t.Run("invalid status returns 400", func(t *testing.T) {
		code, _ := issueGet(t, srv, member, "/api/tenants/acme/prs?status=bogus")
		if code != http.StatusBadRequest {
			t.Errorf("status = %d, want 400", code)
		}
	})
}

func TestBOOP274_TenantArtifacts(t *testing.T) {
	srv, _ := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	member := tokenFor(t, sessions, "acme", 777, store.RoleMember)

	// Raw artifacts are platform-admin only. Every tenant request for the
	// list answers 404, so the route cannot confirm a run id exists.
	t.Run("member cannot list raw artifacts", func(t *testing.T) {
		code, body := issueGet(t, srv, member, "/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/artifacts")
		if code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404; body=%s", code, body)
		}
	})

	t.Run("another tenant's slug answers 404 too", func(t *testing.T) {
		other := tokenFor(t, sessions, "other", 888, store.RoleAdmin)
		code, _ := issueGet(t, srv, other, "/api/tenants/other/runs/boop-acme-boop-1-aaaaaaa/artifacts")
		if code != http.StatusNotFound {
			t.Errorf("status = %d, want 404", code)
		}
	})
}

func TestBOOP274_TenantAudit(t *testing.T) {
	srv, _ := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	member := tokenFor(t, sessions, "acme", 777, store.RoleMember)
	other := tokenFor(t, sessions, "other", 888, store.RoleAdmin)

	t.Run("returns rows stamped by a tenant member", func(t *testing.T) {
		code, body := issueGet(t, srv, member, "/api/tenants/acme/audit")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantAuditResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Events) == 0 {
			t.Errorf("events = %d, want >= 1; body=%s", len(got.Events), body)
		}
	})

	t.Run("filters narrow the response", func(t *testing.T) {
		code, body := issueGet(t, srv, member, "/api/tenants/acme/audit?action=tenant.config.patch")
		if code != http.StatusOK {
			t.Fatalf("status = %d", code)
		}
		var got TenantAuditResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Events) != 1 {
			t.Errorf("events = %d, want 1", len(got.Events))
		}
	})

	t.Run("other tenant sees zero events", func(t *testing.T) {
		code, body := issueGet(t, srv, other, "/api/tenants/other/audit")
		if code != http.StatusOK {
			t.Fatalf("status = %d", code)
		}
		var got TenantAuditResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Events) != 0 {
			t.Errorf("events = %d, want 0", len(got.Events))
		}
	})
}

func TestBOOP274_TenantKPIs(t *testing.T) {
	srv, _ := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	member := tokenFor(t, sessions, "acme", 777, store.RoleMember)

	code, body := issueGet(t, srv, member, "/api/tenants/acme/kpis")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got store.TenantKPI
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if strings.Contains(body, `"daily_review_limit"`) {
		t.Errorf("KPIs expose the deprecated daily limit: %s", body)
	}
	if got.ActiveMembers != 2 {
		t.Errorf("active_members = %d, want 2 (alice + bob)", got.ActiveMembers)
	}
	if got.ReviewsToday != 2 {
		t.Errorf("reviews_today = %d, want 2 (two acme runs in the fixture)", got.ReviewsToday)
	}
}

func TestBOOP274_TenantReports(t *testing.T) {
	srv, _ := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	member := tokenFor(t, sessions, "acme", 777, store.RoleMember)

	for _, dim := range []string{"by-model", "by-skill", "by-user", "by-repo"} {
		t.Run(dim, func(t *testing.T) {
			code, body := issueGet(t, srv, member, "/api/tenants/acme/reports/"+dim)
			if code != http.StatusOK {
				t.Fatalf("%s status = %d, want 200; body=%s", dim, code, body)
			}
			// The handler explicitly coerces a nil
			// store result to []T{} so the wire shape
			// is `[]`, never `null`. A non-array
			// value here means we lost the coercion.
			if !strings.Contains(body, `"buckets":[]`) &&
				!strings.Contains(body, `"buckets":[`) {
				t.Errorf("%s body missing buckets array (must be `[]` or `[...]`, not `null`): %s", dim, body)
			}
			// #1542: dimension is the reports oneOf
			// discriminator — const per endpoint, so
			// consumers can branch on the payload alone.
			if want := `"dimension":"` + dim + `"`; !strings.Contains(body, want) {
				t.Errorf("%s body missing dimension discriminator %s: %s", dim, want, body)
			}
		})
	}

	t.Run("invalid bucket returns 400", func(t *testing.T) {
		code, _ := issueGet(t, srv, member, "/api/tenants/acme/reports/by-model?bucket=lunar")
		if code != http.StatusBadRequest {
			t.Errorf("status = %d, want 400", code)
		}
	})
}

func TestBOOP274_MeTenants(t *testing.T) {
	srv, _ := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	member := tokenFor(t, sessions, "acme", 777, store.RoleMember)

	code, body := issueGet(t, srv, member, "/api/me/tenants")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	tenants, ok := got["tenants"].([]any)
	if !ok {
		t.Fatalf("tenants missing or not array: %v", got["tenants"])
	}
	if len(tenants) != 1 {
		t.Errorf("tenants = %d, want 1", len(tenants))
	}
}

func TestBOOP274_RBACGuard(t *testing.T) {
	srv, _ := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	member := tokenFor(t, sessions, "acme", 777, store.RoleMember)

	for _, path := range []string{
		"/api/tenants/other/runs",
		"/api/tenants/other/prs",
		"/api/tenants/other/audit",
		"/api/tenants/other/kpis",
		"/api/tenants/other/reports/by-model",
	} {
		t.Run("acme member cannot read other "+path, func(t *testing.T) {
			code, _ := issueGet(t, srv, member, path)
			if code != http.StatusForbidden {
				t.Errorf("status = %d, want 403", code)
			}
		})
	}

	t.Run("unauthenticated is 401", func(t *testing.T) {
		code, _ := issueGet(t, srv, "", "/api/tenants/acme/kpis")
		if code != http.StatusUnauthorized {
			t.Errorf("status = %d, want 401", code)
		}
		code, _ = issueGet(t, srv, "", "/api/me/tenants")
		if code != http.StatusUnauthorized {
			t.Errorf("status = %d, want 401", code)
		}
	})
}

// TestBOOP274_NilMapLazyInit is the regression test for
// the P1 #1 finding: a Handler whose rate-limit maps are
// nil must not panic on the first feedback / on-demand
// POST. NewHandler initialises the maps at boot (the
// primary path); this test pins the defence-in-depth
// lazy-init inside allowFeedback / allowOnDemandReview
// so an in-tenant Handler that lost its production
// wiring (a future refactor that drops the make(...)
// calls in NewHandler; a one-off dev test that
// constructs a Handler without the wiring) still serves
// traffic instead of panicking with "assignment to
// entry in nil map".
//
// A pre-seed of the maps here would make this test a
// tautology (the previous version did exactly that);
// this version constructs a Handler with both maps
// nil and asserts the lazy-init fires.
func TestBOOP274_NilMapLazyInit(t *testing.T) {
	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret"},
		store:  nil,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		// Both maps nil. The lazy-init in
		// allowFeedback / allowOnDemandReview must
		// allocate them on first use.
	}
	if wh.feedbackLimiters != nil {
		t.Fatal("test setup: feedbackLimiters should be nil before first call")
	}
	if wh.onDemandReviewLimiters != nil {
		t.Fatal("test setup: onDemandReviewLimiters should be nil before first call")
	}

	// First call to allowFeedback: must not panic,
	// must return true (burst > 0), and must leave
	// the map allocated.
	if !wh.allowFeedback(4242) {
		t.Errorf("first allowFeedback should pass (burst > 0)")
	}
	if wh.feedbackLimiters == nil {
		t.Fatal("feedbackLimiters still nil after allowFeedback (lazy-init regressed)")
	}
	if _, ok := wh.feedbackLimiters[4242]; !ok {
		t.Errorf("allowFeedback should have populated the user entry")
	}

	// First call to allowOnDemandReview: same
	// invariants.
	if !wh.allowOnDemandReview("acme") {
		t.Errorf("first allowOnDemandReview should pass (burst > 0)")
	}
	if wh.onDemandReviewLimiters == nil {
		t.Fatal("onDemandReviewLimiters still nil after allowOnDemandReview (lazy-init regressed)")
	}
	if _, ok := wh.onDemandReviewLimiters["acme"]; !ok {
		t.Errorf("allowOnDemandReview should have populated the tenant entry")
	}

	// A second user / tenant hits the same path —
	// the limiter that fired first is reused; the
	// map is not reset.
	limiter := wh.feedbackLimiters[4242]
	if !wh.allowFeedback(4242) {
		t.Errorf("second allowFeedback should pass (burst > 0)")
	}
	if wh.feedbackLimiters[4242] != limiter {
		t.Errorf("second call must reuse the existing limiter (not allocate a fresh one)")
	}
}

// TestBOOP274_CrossTenantFeedbackRejected is the
// regression test for P1 #2: the run↔tenant bind the
// handler now performs. A tenant-A member POSTing
// feedback on a run that belongs to tenant-B must
// receive 404, never 201. The pre-fix handler accepted
// the row because the FKs were independent and
// validateFindingPKsExist queried the global findings
// table.
func TestBOOP274_CrossTenantFeedbackRejected(t *testing.T) {
	srv, st := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	carol := tokenFor(t, sessions, "other", 888, store.RoleAdmin)
	// carol is an admin of `other`; the run is owned by
	// `acme`. assertRunInTenant must short-circuit
	// before RecordFeedback's FKs accept the row.
	code, body := issuePost(t, srv, carol,
		"/api/tenants/other/runs/boop-acme-boop-1-aaaaaaa/feedback",
		map[string]any{"rating": 3, "category": "other"})
	if code != http.StatusNotFound {
		t.Errorf("status = %d, want 404; body=%s", code, body)
	}
	// No row landed in the wrong tenant.
	events, _, err := st.ListAuditEventsForTenant(context.Background(), "other", store.ListAuditEventsFilter{}, "", 10)
	if err != nil {
		t.Fatalf("audit: %v", err)
	}
	if len(events) != 0 {
		t.Errorf("audit events = %d, want 0 (cross-tenant POST must not produce any)", len(events))
	}
}

// TestBOOP274_TenantFeedbackList is the exit-criterion
// surface: a tenant admin can list the feedback a run
// has received. We POST twice then GET; the array must
// have both rows with rating + category intact.
func TestBOOP274_TenantFeedbackList(t *testing.T) {
	srv, _ := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	admin := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)

	issuePost(t, srv, admin,
		"/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/feedback",
		map[string]any{"rating": 5, "category": "other"})
	issuePost(t, srv, admin,
		"/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/feedback",
		map[string]any{"rating": 2, "category": "noisy"})

	code, body := issueGet(t, srv, admin,
		"/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/feedback")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got TenantFeedbackListResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Feedback) != 2 {
		t.Errorf("feedback = %d, want 2; body=%s", len(got.Feedback), body)
	}
}

// TestBOOP274_FindingPKsScopedToRun is the positive
// regression test for the run-scoped finding-pk
// validator. It posts feedback to run #1 citing the
// finding_pk of a real finding that exists on run #2
// (same tenant, different run). The global
// validateFindingPKsExist would accept this; the
// run-scoped validateFindingPKsInRun must reject it
// with 422. Without this test, the run-scoped scoping
// is not positively proven (the unknown-pk test
// passes under both validators).
func TestBOOP274_FindingPKsScopedToRun(t *testing.T) {
	srv, st := newBOOP274Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	admin := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)
	ctx := context.Background()

	// Resolve the real finding pks for both runs.
	// ReplaceFindings inserts with autoincrement pks;
	// the test queries ListFindings to fetch them
	// back so the test is robust to schema changes.
	findingsRun1, err := st.ListFindings(ctx, "boop-acme-boop-1-aaaaaaa")
	if err != nil {
		t.Fatalf("list findings run 1: %v", err)
	}
	findingsRun2, err := st.ListFindings(ctx, "boop-acme-boop-2-bbbbbbb")
	if err != nil {
		t.Fatalf("list findings run 2: %v", err)
	}
	if len(findingsRun1) == 0 || len(findingsRun2) == 0 {
		t.Fatalf("fixture must seed at least one finding per run; got run1=%d, run2=%d",
			len(findingsRun1), len(findingsRun2))
	}
	pkRun2 := findingsRun2[0].PK
	// Sanity: the run-2 finding's pk must NOT belong
	// to run #1; otherwise the test is a no-op.
	if findingsRun1[0].PK == pkRun2 {
		t.Fatalf("test fixture is degenerate: run #1 and run #2 share pk %d", pkRun2)
	}

	// POST feedback to run #1 citing the run-2 finding's
	// pk. The run-scoped validator must reject this
	// (the global validator would have accepted it).
	code, body := issuePost(t, srv, admin,
		"/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/feedback",
		map[string]any{
			"rating":      3,
			"category":    "noisy",
			"finding_pks": []int64{pkRun2},
		})
	if code != http.StatusUnprocessableEntity {
		t.Fatalf("status = %d, want 422 (run-scoped validator should reject cross-run pk); body=%s",
			code, body)
	}
	if !strings.Contains(body, "do not exist") {
		t.Errorf("body should mention the missing pks; body=%s", body)
	}

	// And the positive control: posting with the
	// correct run-1 pk lands. (The happy-path test
	// already covers the 201 path; this is a sanity
	// that the fixture's pks above are real, not stale.)
	code, body = issuePost(t, srv, admin,
		"/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/feedback",
		map[string]any{
			"rating":      3,
			"category":    "noisy",
			"finding_pks": []int64{findingsRun1[0].PK},
		})
	if code != http.StatusCreated {
		t.Errorf("control: status = %d, want 201; body=%s", code, body)
	}
}

// clampToToday keeps a "recent" timestamp inside the
// CURRENT UTC day: around midnight (00:00-01:00 UTC) a
// seeded run "an hour back" would land "yesterday" and
// flake any runs-today assertion. The previous
// implementation anchored midnight on the argument's OWN
// day, so a 23:5x Oct-5 timestamp sailed through the clamp
// unchanged — the exact 00:00-01:00 UTC case it was
// written for (seen again 2026-10-06 00:04 UTC in the
// receiver -race CI). Anchor on the current clock instead
// and clamp to midnight on the nose: midnight is >= every
// runs-today lower bound and <= `now`, so no consumer
// window (0 >= midnight, 30-day <= now) can exclude it.
func clampToToday(t time.Time) time.Time {
	now := time.Now().UTC()
	midnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	if t.Before(midnight) {
		return midnight
	}
	return t
}
