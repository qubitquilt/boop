package webhook

// BOOP-548 (#1058): contract tests for the runner profile endpoints
// (`GET /api/admin/profiles` and `GET /api/tenants/{id}/profiles`) and
// the `facet` wire field on AdminRun and TenantRun list/detail
// responses.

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

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newProfilesFixture(t *testing.T) (*httptest.Server, *store.Store, *auth.SessionManager) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()

	for _, tc := range []struct{ id, name string }{
		{"acme", "Acme Corp"},
		{"other", "Other Inc"},
	} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{
			ID: tc.id, DisplayName: tc.name, Plan: store.PlanTeam, StorageQuotaGB: 20,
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

	now := clampToToday(time.Now().UTC().Add(-time.Hour))
	for _, run := range []store.Run{
		{
			ID: "boop-review-acme-boop-1-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1,
			CommitSHA: "aaaaaaa", BaseRef: "main", ReviewNumber: 1, InstallationID: 1,
			Status: store.StatusSucceeded, StartedAt: now, TenantID: "acme",
			Facet: "", // empty legacy value must serialize as "review"
		},
		{
			ID: "boop-review-autofix-acme-boop-2-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 2,
			CommitSHA: "bbbbbbb", BaseRef: "main", ReviewNumber: 1, InstallationID: 1,
			Status: store.StatusSucceeded, StartedAt: now.Add(time.Minute), TenantID: "acme",
			Facet: store.ProfileReviewAutofix,
		},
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
	mux.HandleFunc("GET /api/admin/profiles", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminListProfiles)))
	mux.HandleFunc("GET /api/tenants/{id}/profiles", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantListProfiles)))
	mux.HandleFunc("GET /api/admin/runs", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunsList)))
	mux.HandleFunc("GET /api/admin/runs/{id}", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunGet)))
	mux.HandleFunc("GET /api/tenants/{id}/runs", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRuns)))
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantRunGet)))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st, sessions
}

func TestProfiles_AuthAndResponseShape(t *testing.T) {
	srv, _, sessions := newProfilesFixture(t)

	platformAdmin := sessionToken(t, sessions, "acme", 9090, store.RoleMember)
	tenantAdmin := sessionToken(t, sessions, "acme", 4242, store.RoleAdmin)
	tenantMember := sessionToken(t, sessions, "acme", 777, store.RoleMember)
	otherAdmin := sessionToken(t, sessions, "other", 888, store.RoleAdmin)

	t.Run("admin endpoint gates auth and returns seeded profiles", func(t *testing.T) {
		if code, _ := tenantAPIGet(t, srv, "", "/api/admin/profiles"); code != http.StatusUnauthorized {
			t.Errorf("anonymous status = %d, want 401", code)
		}
		if code, _ := tenantAPIGet(t, srv, tenantMember, "/api/admin/profiles"); code != http.StatusForbidden {
			t.Errorf("member status = %d, want 403", code)
		}
		if code, _ := tenantAPIGet(t, srv, tenantAdmin, "/api/admin/profiles"); code != http.StatusForbidden {
			t.Errorf("tenant admin status = %d, want 403", code)
		}

		code, body := tenantAPIGet(t, srv, platformAdmin, "/api/admin/profiles")
		if code != http.StatusOK {
			t.Fatalf("admin status = %d, want 200; body=%s", code, body)
		}
		if strings.Contains(body, `"enabled_tools":null`) {
			t.Fatalf("enabled_tools serialized as null, want []: %s", body)
		}
		if !strings.Contains(body, `"enabled_tools":[]`) {
			t.Errorf("expected non-null empty enabled_tools array in body: %s", body)
		}
		var got ProfilesResponse
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v; body=%s", err, body)
		}
		byName := map[string]RunnerProfileResponse{}
		for _, p := range got.Profiles {
			byName[p.Name] = p
		}
		rev, ok := byName[store.ProfileReview]
		if !ok {
			t.Fatalf("missing %q profile in %+v", store.ProfileReview, got.Profiles)
		}
		if rev.Engine != store.EngineOpencode || rev.RepositoryScope != "repo" || rev.ResourceClass != store.ResourceClassStandard {
			t.Errorf("review profile = %+v", rev)
		}
		if rev.TokenPermissions["contents"] != "read" {
			t.Errorf("review contents permission = %q, want read", rev.TokenPermissions["contents"])
		}
		autofix, ok := byName[store.ProfileReviewAutofix]
		if !ok {
			t.Fatalf("missing %q profile in %+v", store.ProfileReviewAutofix, got.Profiles)
		}
		if autofix.TokenPermissions["contents"] != "write" {
			t.Errorf("review-autofix contents permission = %q, want write", autofix.TokenPermissions["contents"])
		}
		triage, ok := byName[store.ProfileTriage]
		if !ok {
			t.Fatalf("missing %q profile in %+v", store.ProfileTriage, got.Profiles)
		}
		if triage.TokenPermissions["contents"] != "read" || triage.TokenPermissions["issues"] != "write" {
			t.Errorf("triage permissions = %v", triage.TokenPermissions)
		}
		if triage.JobDeadlineSeconds != 600 || triage.ResourceClass != store.ResourceClassLight {
			t.Errorf("triage deadline/resource_class = %d/%q, want 600/light", triage.JobDeadlineSeconds, triage.ResourceClass)
		}
		planning, ok := byName[store.ProfilePlanning]
		if !ok {
			t.Fatalf("missing %q profile in %+v", store.ProfilePlanning, got.Profiles)
		}
		if planning.TokenPermissions["contents"] != "read" || planning.TokenPermissions["issues"] != "read" || planning.TokenPermissions["metadata"] != "read" {
			t.Errorf("planning permissions = %v", planning.TokenPermissions)
		}
		if planning.JobDeadlineSeconds != 900 || planning.ResourceClass != store.ResourceClassLight {
			t.Errorf("planning deadline/resource_class = %d/%q, want 900/light", planning.JobDeadlineSeconds, planning.ResourceClass)
		}
	})

	t.Run("tenant endpoint gates membership and returns seeded profiles", func(t *testing.T) {
		if code, _ := tenantAPIGet(t, srv, "", "/api/tenants/acme/profiles"); code != http.StatusUnauthorized {
			t.Errorf("anonymous status = %d, want 401", code)
		}
		if code, _ := tenantAPIGet(t, srv, otherAdmin, "/api/tenants/acme/profiles"); code != http.StatusForbidden {
			t.Errorf("other tenant status = %d, want 403", code)
		}
		if code, _ := tenantAPIGet(t, srv, platformAdmin, "/api/tenants/acme/profiles"); code != http.StatusForbidden {
			t.Errorf("platform admin without membership status = %d, want 403", code)
		}

		for _, tc := range []struct {
			name string
			tok  string
		}{
			{"member", tenantMember},
			{"admin", tenantAdmin},
		} {
			code, body := tenantAPIGet(t, srv, tc.tok, "/api/tenants/acme/profiles")
			if code != http.StatusOK {
				t.Fatalf("%s status = %d, want 200; body=%s", tc.name, code, body)
			}
			if strings.Contains(body, `"enabled_tools":null`) {
				t.Fatalf("%s: enabled_tools serialized as null: %s", tc.name, body)
			}
			var got ProfilesResponse
			if err := json.Unmarshal([]byte(body), &got); err != nil {
				t.Fatalf("%s decode: %v", tc.name, err)
			}
			if len(got.Profiles) < 2 {
				t.Fatalf("%s profiles = %+v, want at least review and review-autofix", tc.name, got.Profiles)
			}
		}
	})
}

func TestProfiles_DisabledStoreAndStoreError(t *testing.T) {
	t.Run("nil store returns 503 for both handlers", func(t *testing.T) {
		h := &Handler{logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
		for _, tc := range []struct {
			name string
			fn   http.HandlerFunc
			path string
		}{
			{"admin", h.AdminListProfiles, "/api/admin/profiles"},
			{"tenant", h.TenantListProfiles, "/api/tenants/acme/profiles"},
		} {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			tc.fn(rec, req)
			if rec.Code != http.StatusServiceUnavailable {
				t.Errorf("%s nil store status = %d, want 503", tc.name, rec.Code)
			}
		}
	})

	t.Run("closed store returns 500 for both handlers", func(t *testing.T) {
		st := storetest.Open(t)
		if err := st.Close(); err != nil {
			t.Fatalf("close store: %v", err)
		}
		h := &Handler{store: st, logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
		for _, tc := range []struct {
			name string
			fn   http.HandlerFunc
			path string
		}{
			{"admin", h.AdminListProfiles, "/api/admin/profiles"},
			{"tenant", h.TenantListProfiles, "/api/tenants/acme/profiles"},
		} {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			tc.fn(rec, req)
			if rec.Code != http.StatusInternalServerError {
				t.Errorf("%s closed store status = %d, want 500", tc.name, rec.Code)
			}
		}
	})
}

func TestRuns_ExposeFacetOnAdminAndTenantResponses(t *testing.T) {
	srv, _, sessions := newProfilesFixture(t)
	platformAdmin := sessionToken(t, sessions, "acme", 9090, store.RoleMember)
	tenantMember := sessionToken(t, sessions, "acme", 777, store.RoleMember)

	t.Run("admin runs list and detail expose facet", func(t *testing.T) {
		code, body := tenantAPIGet(t, srv, platformAdmin, "/api/admin/runs")
		if code != http.StatusOK {
			t.Fatalf("admin list status = %d, want 200; body=%s", code, body)
		}
		var list AdminRunsResponse
		if err := json.Unmarshal([]byte(body), &list); err != nil {
			t.Fatalf("decode list: %v", err)
		}
		facets := map[string]string{}
		for _, r := range list.Runs {
			facets[r.ID] = r.Facet
		}
		if facets["boop-review-acme-boop-1-aaaaaaa"] != store.ProfileReview {
			t.Errorf("default run facet = %q, want %q", facets["boop-review-acme-boop-1-aaaaaaa"], store.ProfileReview)
		}
		if facets["boop-review-autofix-acme-boop-2-bbbbbbb"] != store.ProfileReviewAutofix {
			t.Errorf("autofix run facet = %q, want %q", facets["boop-review-autofix-acme-boop-2-bbbbbbb"], store.ProfileReviewAutofix)
		}

		for _, tc := range []struct {
			id   string
			want string
		}{
			{"boop-review-acme-boop-1-aaaaaaa", store.ProfileReview},
			{"boop-review-autofix-acme-boop-2-bbbbbbb", store.ProfileReviewAutofix},
		} {
			code, body := tenantAPIGet(t, srv, platformAdmin, "/api/admin/runs/"+tc.id)
			if code != http.StatusOK {
				t.Fatalf("admin detail %s status = %d, want 200; body=%s", tc.id, code, body)
			}
			var detail AdminRunWithDiagnostics
			if err := json.Unmarshal([]byte(body), &detail); err != nil {
				t.Fatalf("decode detail %s: %v", tc.id, err)
			}
			if detail.Facet != tc.want {
				t.Errorf("admin detail %s facet = %q, want %q", tc.id, detail.Facet, tc.want)
			}
		}
	})

	t.Run("tenant runs list and detail expose facet", func(t *testing.T) {
		code, body := tenantAPIGet(t, srv, tenantMember, "/api/tenants/acme/runs")
		if code != http.StatusOK {
			t.Fatalf("tenant list status = %d, want 200; body=%s", code, body)
		}
		var list TenantRunsResponse
		if err := json.Unmarshal([]byte(body), &list); err != nil {
			t.Fatalf("decode list: %v", err)
		}
		if len(list.Runs) != 1 || list.Runs[0].Facet != store.ProfileReview {
			t.Errorf("tenant default list runs = %+v, want 1 review run with facet=review", list.Runs)
		}

		code, body = tenantAPIGet(t, srv, tenantMember, "/api/tenants/acme/runs?facet=review-autofix")
		if code != http.StatusOK {
			t.Fatalf("tenant autofix list status = %d, want 200; body=%s", code, body)
		}
		var autofixList TenantRunsResponse
		if err := json.Unmarshal([]byte(body), &autofixList); err != nil {
			t.Fatalf("decode autofix list: %v", err)
		}
		if len(autofixList.Runs) != 1 || autofixList.Runs[0].Facet != store.ProfileReviewAutofix {
			t.Errorf("tenant autofix list runs = %+v, want 1 review-autofix run", autofixList.Runs)
		}

		for _, tc := range []struct {
			id   string
			want string
		}{
			{"boop-review-acme-boop-1-aaaaaaa", store.ProfileReview},
			{"boop-review-autofix-acme-boop-2-bbbbbbb", store.ProfileReviewAutofix},
		} {
			code, body := tenantAPIGet(t, srv, tenantMember, "/api/tenants/acme/runs/"+tc.id)
			if code != http.StatusOK {
				t.Fatalf("tenant detail %s status = %d, want 200; body=%s", tc.id, code, body)
			}
			var detail TenantRunResponse
			if err := json.Unmarshal([]byte(body), &detail); err != nil {
				t.Fatalf("decode detail %s: %v", tc.id, err)
			}
			if detail.Facet != tc.want {
				t.Errorf("tenant detail %s facet = %q, want %q", tc.id, detail.Facet, tc.want)
			}
		}
	})
}
