package webhook

// BOOP-25: the tenant API endpoints end-to-end, composed
// exactly the way main.go wires them — RequireSession
// outermost, RequireTenantRole / RequirePlatformAdmin
// inside. The middleware-level matrix lives in
// internal/auth; these tests pin the HTTP surfaces the
// BOOP-25 exit criterion names.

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
	"time"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

// newTenantAPIFixture wires a real store, a webhook handler
// over it, and the auth middlewares in main.go's
// composition. Actors: 4242 (admin@acme), 777 (member@acme),
// 888 (admin@other), 999 (no membership anywhere), 9090
// (platform admin, no membership anywhere).
func newTenantAPIFixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	for _, tc := range []struct{ id, name string }{
		{"acme", "Acme Corp"},
		{"other", "Other Inc"},
	} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{ID: tc.id, DisplayName: tc.name, Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 10}); err != nil {
			t.Fatalf("seed tenant %s: %v", tc.id, err)
		}
	}
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{TenantID: "acme", Owner: "acme", Name: "boop", DefaultBranch: "main"}); err != nil {
		t.Fatalf("seed repo: %v", err)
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
	// Anchor each run independently so a suite start next
	// to midnight (00:00-01:00 UTC) cannot demote a run to
	// yesterday and zero out the runs_today assertion.
	run1At := clampToToday(time.Now().UTC().Add(-time.Hour))
	run2At := clampToToday(run1At.Add(time.Minute))
	run3At := clampToToday(run1At.Add(2 * time.Minute))
	for _, run := range []store.Run{
		{ID: "boop-acme-boop-1-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1, CommitSHA: "aaaaaaa", BaseRef: "main", ReviewNumber: 1, Reason: "pull_request.opened", InstallationID: 1, Status: store.StatusSucceeded, StartedAt: run1At, TenantID: "acme"},
		{ID: "boop-acme-boop-2-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 2, CommitSHA: "bbbbbbb", BaseRef: "main", ReviewNumber: 1, Reason: "pull_request.opened", InstallationID: 1, Status: store.StatusRunning, StartedAt: run2At, TenantID: "acme"},
		{ID: "boop-other-repo-1-ccccccc", Owner: "other", Repo: "repo", PRNumber: 1, CommitSHA: "ccccccc", BaseRef: "main", ReviewNumber: 1, Reason: "pull_request.opened", InstallationID: 2, Status: store.StatusSucceeded, StartedAt: run3At, TenantID: "other"},
	} {
		if _, err := st.UpsertRun(ctx, run); err != nil {
			t.Fatalf("seed run %s: %v", run.ID, err)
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
	sessions.SetPlatformAdminIDs([]int64{9090})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tenants/{id}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantSummary)))
	mux.HandleFunc("GET /api/tenants/{id}/runs", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRuns)))
	mux.HandleFunc("GET /api/admin/metrics", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminMetricsKpi)))
	mux.HandleFunc("GET /api/admin/runs/{id}/events", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunEvents)))
	mux.HandleFunc("GET /api/admin/runs/{id}/lifecycle", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunLifecycle)))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/events", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRunEvents)))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/lifecycle", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRunLifecycle)))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/summary", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRunSummary)))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/events/{spanID}/detail", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRunEventDetail)))
	mux.HandleFunc("POST /api/runs/{id}/events", wh.RecordRunEvents)
	mux.HandleFunc("GET /api/me", authH.RequireSession(authH.Me))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

// sessionToken mints a session JWT for the actor.
func sessionToken(t *testing.T, sessions *auth.SessionManager, tenantID string, userID int64, role store.Role) string {
	t.Helper()
	tok, err := sessions.Mint(tenantID, userID, role)
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	return tok
}

// tenantAPIGet issues an authenticated GET against the test
// server and returns the status + body.
func tenantAPIGet(t *testing.T, srv *httptest.Server, tok, path string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, srv.URL+path, nil)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if tok != "" {
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
	}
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

// TestTenantRuns_LimitStatusValidation is the BOOP-76
// acceptance surface: an unparseable ?limit is a 400 with the
// field named (same field+reason shape the tenant-config API
// uses, at bad-request status), a non-positive limit is a 400,
// an unknown ?status is a 400, and absent params keep today's
// defaults (the default page, no status filter).
func TestTenantRuns_WaitingStatusFilter(t *testing.T) {
	srv, st := newTenantAPIFixture(t)
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	member := sessionToken(t, sessions, "acme", 777, store.RoleMember)

	ctx := context.Background()
	// Whole seconds survive the Postgres round trip exactly, so the
	// response assertion can compare the instant, not just presence.
	now := time.Now().UTC().Add(-time.Minute).Truncate(time.Second)
	queuedAt := now.Add(time.Minute)
	parkedAt := now.Add(2 * time.Minute)
	for _, run := range []store.Run{
		{ID: "boop-acme-boop-w1-1111111", Owner: "acme", Repo: "boop", PRNumber: 21, CommitSHA: "1111111", BaseRef: "main", ReviewNumber: 1, InstallationID: 1, Status: store.StatusQueued, EnqueuedAt: &queuedAt, TenantID: "acme"},
		{ID: "boop-acme-boop-w2-2222222", Owner: "acme", Repo: "boop", PRNumber: 22, CommitSHA: "2222222", BaseRef: "main", ReviewNumber: 1, InstallationID: 1, Status: store.StatusParked, EnqueuedAt: &parkedAt, TenantID: "acme"},
	} {
		if _, err := st.UpsertRun(ctx, run); err != nil {
			t.Fatalf("seed %s: %v", run.ID, err)
		}
	}

	for _, tc := range []struct {
		status string
		want   map[string]time.Time
	}{
		{"queued", map[string]time.Time{"boop-acme-boop-w1-1111111": queuedAt}},
		{"parked", map[string]time.Time{"boop-acme-boop-w2-2222222": parkedAt}},
		{"waiting", map[string]time.Time{
			"boop-acme-boop-w1-1111111": queuedAt,
			"boop-acme-boop-w2-2222222": parkedAt,
		}},
	} {
		t.Run(tc.status, func(t *testing.T) {
			code, body := tenantAPIGet(t, srv, member, "/api/tenants/acme/runs?status="+tc.status)
			if code != http.StatusOK {
				t.Fatalf("status = %d, want 200; body=%s", code, body)
			}
			var got TenantRunsResponse
			if err := json.Unmarshal([]byte(body), &got); err != nil {
				t.Fatalf("decode: %v; body=%s", err, body)
			}
			if len(got.Runs) != len(tc.want) {
				t.Fatalf("runs = %+v, want %d", got.Runs, len(tc.want))
			}
			for _, r := range got.Runs {
				wantEnqueued, ok := tc.want[r.ID]
				if !ok {
					t.Errorf("unexpected run %s in %s filter", r.ID, tc.status)
					continue
				}
				// A waiting run has no start, but the dashboard's
				// wait label reads enqueued_at. Pin both the absence
				// and the exact value: returning created_at would
				// pass a presence check but render the wrong wait.
				if r.StartedAt != nil {
					t.Errorf("run %s: started_at = %v, want absent for a waiting run", r.ID, r.StartedAt)
				}
				if r.EnqueuedAt == nil {
					t.Errorf("run %s: enqueued_at absent; the wait label needs it", r.ID)
				} else if !r.EnqueuedAt.Equal(wantEnqueued) {
					t.Errorf("run %s: enqueued_at = %v, want %v", r.ID, r.EnqueuedAt, wantEnqueued)
				}
			}
		})
	}
}

func TestTenantRuns_LimitStatusValidation(t *testing.T) {
	srv, st := newTenantAPIFixture(t)
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	member := sessionToken(t, sessions, "acme", 777, store.RoleMember)

	decodeParamError := func(t *testing.T, body string) (string, string) {
		t.Helper()
		var got struct {
			Field   string `json:"field"`
			Message string `json:"message"`
		}
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode param error: %v; body=%s", err, body)
		}
		return got.Field, got.Message
	}

	for _, tc := range []struct{ name, query string }{
		{"unparseable limit", "/api/tenants/acme/runs?limit=abc"},
		{"zero limit", "/api/tenants/acme/runs?limit=0"},
		{"negative limit", "/api/tenants/acme/runs?limit=-1"},
		{"above max", "/api/tenants/acme/runs?limit=201"},
		{"unknown status", "/api/tenants/acme/runs?status=bogus"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, body := tenantAPIGet(t, srv, member, tc.query)
			if code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body=%s", code, body)
			}
			field, message := decodeParamError(t, body)
			want := "limit"
			if strings.Contains(tc.query, "status") {
				want = "status"
			}
			if field != want {
				t.Errorf("field = %q, want %q", field, want)
			}
			if message == "" {
				t.Errorf("message empty (reason not named)")
			}
		})
	}

	t.Run("absent params keep defaults", func(t *testing.T) {
		code, body := tenantAPIGet(t, srv, member, "/api/tenants/acme/runs")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantRunsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 2 {
			t.Errorf("runs = %d, want 2 (no status filter applied)", len(got.Runs))
		}
	})

	t.Run("valid status filters", func(t *testing.T) {
		code, body := tenantAPIGet(t, srv, member, "/api/tenants/acme/runs?status=running")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantRunsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 1 || got.Runs[0].ID != "boop-acme-boop-2-bbbbbbb" {
			t.Errorf("runs = %+v, want only the running run", got.Runs)
		}
	})

	t.Run("valid limit truncates the page", func(t *testing.T) {
		// Seed enough runs above the store's default for a
		// smaller page size to be observable.
		ctx := context.Background()
		base := time.Now().UTC().Add(-2 * time.Hour)
		for i := 0; i < 5; i++ {
			seed := store.Run{
				ID:    fmt.Sprintf("boop-acme-boop-paged-%d-cccccc%d", i, i),
				Owner: "acme", Repo: "boop", PRNumber: 100 + i,
				CommitSHA: "cccccc", BaseRef: "main", ReviewNumber: 1,
				InstallationID: 1, Status: store.StatusSucceeded,
				StartedAt: base.Add(time.Duration(i) * time.Minute), TenantID: "acme",
			}
			if _, err := st.UpsertRun(ctx, seed); err != nil {
				t.Fatalf("seed paged run %d: %v", i, err)
			}
		}
		code, body := tenantAPIGet(t, srv, member, "/api/tenants/acme/runs?limit=3")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantRunsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 3 {
			t.Errorf("runs = %d, want 3", len(got.Runs))
		}
	})
}

// BOOP-25 exit criterion: a member reads their tenant's
// summary and runs; the same-shaped roles cannot cross the
// tenant boundary; a non-member is 403 everywhere; a
// platform admin reads /api/admin/metrics but is still not
// a tenant member.
func TestTenantAPI_EndToEnd(t *testing.T) {
	srv, st := newTenantAPIFixture(t)
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})

	admin := sessionToken(t, sessions, "acme", 4242, store.RoleAdmin)
	member := sessionToken(t, sessions, "acme", 777, store.RoleMember)
	outsider := sessionToken(t, sessions, "other", 999, store.RoleMember)
	platformAdmin := sessionToken(t, sessions, "acme", 9090, store.RoleMember)

	t.Run("member reads tenant summary", func(t *testing.T) {
		code, body := tenantAPIGet(t, srv, member, "/api/tenants/acme")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantSummaryResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got.ID != "acme" || got.DisplayName != "Acme Corp" || got.Plan != "free" {
			t.Errorf("summary = %+v", got)
		}
		if got.RepoCount != 1 {
			t.Errorf("repo_count = %d, want 1", got.RepoCount)
		}
		// BOOP-26: the plan-limit block rides on the
		// summary — the billing page (BOOP-42) renders
		// it without a second endpoint. The seeded row
		// wrote the limits explicitly; the response must
		// echo them verbatim.
		if got.PlanLimits.StorageQuotaGB != 10 {
			t.Errorf("plan_limits = %+v, want the seeded row's values", got.PlanLimits)
		}
		if got.OverrideBounds.Threshold != store.TenantThresholdBounds() {
			t.Errorf("override_bounds.threshold = %+v, want %+v", got.OverrideBounds.Threshold, store.TenantThresholdBounds())
		}
		if got.OverrideBounds.Routing != store.TenantRoutingBounds() {
			t.Errorf("override_bounds.routing = %+v, want %+v", got.OverrideBounds.Routing, store.TenantRoutingBounds())
		}
		if strings.Contains(body, `"daily_review_limit"`) {
			t.Errorf("summary exposes the deprecated daily limit: %s", body)
		}
	})
	t.Run("plan limits reflect the ladder on a team row", func(t *testing.T) {
		// The homelab seed (BOOP-26) stamps the ladder's
		// team rung onto the row; the summary must
		// surface it verbatim. Seed the row through the
		// same spec the seed uses and put carol (an
		// existing user) on it so the RBAC gate passes.
		ctx := context.Background()
		spec := store.PlanSpecFor(store.PlanTeam)
		if _, err := st.UpsertTenant(ctx, store.Tenant{
			ID: "powers", DisplayName: "Powers", Plan: spec.Plan,
			PriorityClass: spec.PriorityClass, StorageQuotaGB: spec.StorageQuotaGB,
			MonthlyReviewLimit: spec.MonthlyReviewLimit,
		}); err != nil {
			t.Fatalf("seed powers: %v", err)
		}
		if _, err := st.UpsertMembership(ctx, store.Membership{
			TenantID: "powers", UserID: 888, Role: store.RoleAdmin, GitHubLogin: "carol",
		}); err != nil {
			t.Fatalf("seed powers membership: %v", err)
		}
		carol := sessionToken(t, sessions, "powers", 888, store.RoleAdmin)
		code, body := tenantAPIGet(t, srv, carol, "/api/tenants/powers")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		var got TenantSummaryResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got.Plan != string(store.PlanTeam) {
			t.Errorf("plan = %q, want team", got.Plan)
		}
		want := PlanLimits{
			PriorityClass:             spec.PriorityClass,
			StorageQuotaGB:            spec.StorageQuotaGB,
			MonthlyPriceUSD:           spec.MonthlyPriceUSD,
			PlatformTokenBudgetUSD:    spec.PlatformTokenBudgetUSD,
			BillingMode:               "platform",
			MaxReviewDepth:            string(spec.MaxReviewDepth),
			MaxConcurrentReviews:      spec.MaxConcurrentReviews,
			IntelligenceRetentionDays: spec.IntelligenceRetentionDays,
		}
		if got.PlanLimits != want {
			t.Errorf("plan_limits = %+v, want %+v", got.PlanLimits, want)
		}
	})
	t.Run("admin reads tenant summary too (member floor)", func(t *testing.T) {
		if code, _ := tenantAPIGet(t, srv, admin, "/api/tenants/acme"); code != http.StatusOK {
			t.Errorf("status = %d, want 200", code)
		}
	})
	t.Run("member reads only their tenant's runs", func(t *testing.T) {
		code, body := tenantAPIGet(t, srv, member, "/api/tenants/acme/runs")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", code, body)
		}
		if !strings.Contains(body, `"tenant_id":"acme"`) {
			t.Errorf("body should carry acme runs: %s", body)
		}
		if strings.Contains(body, "other") {
			t.Errorf("body leaks other-tenant rows: %s", body)
		}
		var got ListRunsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 2 {
			t.Errorf("runs = %d, want 2", len(got.Runs))
		}
	})
	t.Run("member cannot read another tenant", func(t *testing.T) {
		if code, _ := tenantAPIGet(t, srv, member, "/api/tenants/other"); code != http.StatusForbidden {
			t.Errorf("status = %d, want 403", code)
		}
		if code, _ := tenantAPIGet(t, srv, member, "/api/tenants/other/runs"); code != http.StatusForbidden {
			t.Errorf("runs: status = %d, want 403", code)
		}
	})
	t.Run("non-member is 403 everywhere", func(t *testing.T) {
		if code, _ := tenantAPIGet(t, srv, outsider, "/api/tenants/acme"); code != http.StatusForbidden {
			t.Errorf("summary: status = %d, want 403", code)
		}
		if code, _ := tenantAPIGet(t, srv, outsider, "/api/tenants/acme/runs"); code != http.StatusForbidden {
			t.Errorf("runs: status = %d, want 403", code)
		}
		if code, _ := tenantAPIGet(t, srv, outsider, "/api/tenants/ghost"); code != http.StatusForbidden {
			t.Errorf("ghost tenant: status = %d, want 403", code)
		}
	})
	t.Run("platform admin reads metrics but is not a tenant member", func(t *testing.T) {
		code, body := tenantAPIGet(t, srv, platformAdmin, "/api/admin/metrics")
		if code != http.StatusOK {
			t.Fatalf("metrics: status = %d, want 200; body=%s", code, body)
		}
		var got store.PlatformKPIBlock
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		// BOOP-32: /api/admin/metrics is the KPI block
		// now. 3 tenants: acme + other from the fixture
		// plus the powers row the plan-limits subtest
		// seeded; the 3 seeded runs started within the
		// last hour (the fixture clock), so runs_today
		// counts all 3.
		if got.ActiveTenants != 3 || got.RunsToday != 3 {
			t.Errorf("metrics = %+v, want 3 active tenants / 3 runs today", got)
		}
		if code, _ := tenantAPIGet(t, srv, platformAdmin, "/api/tenants/acme"); code != http.StatusForbidden {
			t.Errorf("platform admin without membership: status = %d, want 403", code)
		}
	})
	t.Run("member is not a platform admin", func(t *testing.T) {
		if code, _ := tenantAPIGet(t, srv, member, "/api/admin/metrics"); code != http.StatusForbidden {
			t.Errorf("status = %d, want 403", code)
		}
	})
	t.Run("unauthenticated is 401", func(t *testing.T) {
		if code, _ := tenantAPIGet(t, srv, "", "/api/tenants/acme"); code != http.StatusUnauthorized {
			t.Errorf("status = %d, want 401", code)
		}
		if code, _ := tenantAPIGet(t, srv, "", "/api/admin/metrics"); code != http.StatusUnauthorized {
			t.Errorf("metrics: status = %d, want 401", code)
		}
	})
	t.Run("/api/me carries platform_admin for the admin id", func(t *testing.T) {
		code, body := tenantAPIGet(t, srv, platformAdmin, "/api/me")
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200", code)
		}
		if !strings.Contains(body, `"platform_admin":true`) {
			t.Errorf("body missing platform_admin: %s", body)
		}
	})
}

// BOOP-76: GET /api/tenants/{id}/runs query-param validation
// is uniform — every present-but-invalid ?from/?to/?status/
// ?limit is a 400 naming the field, while absent params keep
// the defaults. These pin the HTTP branches end-to-end
// (RequireSession → RequireTenantRole → handler) the way
// main.go composes them.
func TestTenantRuns_QueryValidation(t *testing.T) {
	srv, _ := newTenantAPIFixture(t)
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	member := sessionToken(t, sessions, "acme", 777, store.RoleMember)

	for _, row := range []struct {
		path string
		want int
	}{
		{"/api/tenants/acme/runs", http.StatusOK},
		{"/api/tenants/acme/runs?limit=abc", http.StatusBadRequest},
		{"/api/tenants/acme/runs?limit=0", http.StatusBadRequest},
		{"/api/tenants/acme/runs?limit=-3", http.StatusBadRequest},
		{"/api/tenants/acme/runs?status=bogus", http.StatusBadRequest},
		{"/api/tenants/acme/runs?limit=", http.StatusOK},
	} {
		t.Run(row.path, func(t *testing.T) {
			code, body := tenantAPIGet(t, srv, member, row.path)
			if code != row.want {
				t.Errorf("status = %d, want %d; body=%s", code, row.want, body)
			}
			if row.want == http.StatusBadRequest && body == "" {
				t.Errorf("400 body must name the field; got %q", body)
			}
		})
	}

	t.Run("valid filters still work", func(t *testing.T) {
		code, body := tenantAPIGet(t, srv, member, "/api/tenants/acme/runs?status=succeeded&limit=1")
		if code != http.StatusOK {
			t.Fatalf("status = %d; body=%s", code, body)
		}
		var got TenantRunsResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(got.Runs) != 1 {
			t.Errorf("runs = %d, want 1 (only the seeded succeeded run)", len(got.Runs))
		}
	})
}

// BOOP-413: the tenant run list carries the run's stage rows — the
// macro row with no scope and the sub-stage with its host — the same
// rows the run detail projects, where it used to ship `stages: []`
// for a run that had stage rows. The stage timeline keys a row by
// (scope, stage), so the scope half has to reach the list too.
func TestBOOP413_TenantRunListCarriesStageRows(t *testing.T) {
	srv, st := newTenantAPIFixture(t)
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	member := sessionToken(t, sessions, "acme", 777, store.RoleMember)

	// The first acme run has a macro stage row and a sub-stage row;
	// the second has none, so the list also pins the empty shape.
	ctx := context.Background()
	const run1 = "boop-acme-boop-1-aaaaaaa"
	const run2 = "boop-acme-boop-2-bbbbbbb"
	if _, err := st.UpsertRunStage(ctx, store.RunStage{
		RunID: run1, Stage: "handshake", Status: "passed",
		StartedAt: clampToToday(time.Now().UTC()),
	}); err != nil {
		t.Fatalf("seed macro stage: %v", err)
	}
	if _, err := st.UpsertRunStage(ctx, store.RunStage{
		RunID: run1, Scope: "sniff", Stage: "narrate", Status: "passed",
		StartedAt: clampToToday(time.Now().UTC().Add(time.Minute)),
	}); err != nil {
		t.Fatalf("seed sub-stage: %v", err)
	}

	code, body := tenantAPIGet(t, srv, member, "/api/tenants/acme/runs")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got TenantRunsResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	byRun := map[string]TenantRunResponse{}
	for _, r := range got.Runs {
		byRun[r.ID] = r
	}
	first, ok := byRun[run1]
	if !ok {
		t.Fatalf("run %s missing from the list", run1)
	}
	if len(first.Stages) != 2 {
		t.Fatalf("run stages = %d, want 2", len(first.Stages))
	}
	byStage := map[string]string{}
	for _, s := range first.Stages {
		scope := ""
		if s.Scope != nil {
			scope = *s.Scope
		}
		byStage[s.Stage] = scope
	}
	if byStage["narrate"] != "sniff" {
		t.Errorf("sub-stage scope = %q, want %q (the sub-stage carries its host)", byStage["narrate"], "sniff")
	}
	if byStage["handshake"] != "" {
		t.Errorf("macro scope = %q, want empty (the macro stage carries none)", byStage["handshake"])
	}

	second, ok := byRun[run2]
	if !ok {
		t.Fatalf("run %s missing from the list", run2)
	}
	if second.Stages == nil || len(second.Stages) != 0 {
		t.Errorf("stage-less run stages = %#v, want an empty (never null) list", second.Stages)
	}
	if !strings.Contains(body, `"stages":[]`) {
		t.Errorf("body = %s, want a literal empty stages array for the stage-less run", body)
	}
}
