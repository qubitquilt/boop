package webhook

// BOOP-44: the platform-settings surface tests — the
// feature-flag CRUD + the submit-time resolution (the exit
// criterion's spine: toggle a flag → the next Job's env
// carries the resolved set), the admin management rows, the
// model-mix aggregation, and the secret-rotation read.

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

// newSettingsFixture wires a real store + admin-gated
// settings routes the way main.go does (admin cookie through
// the RequireSession fallback).
func newSettingsFixture(t *testing.T) (*httptest.Server, *store.Store, *auth.SessionManager) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	wh := &Handler{
		cfg:         Config{TargetNamespace: "dev-tools", JobTokenSecret: "test-job-token-secret"},
		store:       st,
		logger:      slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kmsProvider: nil,
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	adminSessions, err := auth.NewSessionManager("test-admin-session-jwt-secret")
	if err != nil {
		t.Fatalf("admin session manager: %v", err)
	}
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, AdminSessions: adminSessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/admin/settings/flags", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminFlagsList)))
	mux.HandleFunc("PUT /api/admin/settings/flags/{tenantId}/{flagKey}", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminFlagUpsert)))
	mux.HandleFunc("DELETE /api/admin/settings/flags/{tenantId}/{flagKey}", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminFlagDelete)))
	mux.HandleFunc("GET /api/admin/settings/admins", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminAdminsList)))
	mux.HandleFunc("POST /api/admin/settings/admins", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminAdminGrant)))
	mux.HandleFunc("DELETE /api/admin/settings/admins/{sub}", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminAdminRevoke)))
	mux.HandleFunc("GET /api/admin/settings/secret-rotation", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminSecretRotation)))
	mux.HandleFunc("GET /api/admin/metrics/models", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminModelMix)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st, adminSessions
}

func settingsRequest(t *testing.T, srv *httptest.Server, token, method, path, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	if token != "" {
		req.AddCookie(&http.Cookie{Name: auth.AdminSessionCookieName, Value: token})
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(raw)
}

func TestAdminFlags_UpsertListAudit(t *testing.T) {
	srv, st, sessions := newSettingsFixture(t)
	tok, err := sessions.MintAdminSession("settings-admin")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}

	code, body := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/sample", `{"enabled":true,"rollout_pct":50}`)
	if code != http.StatusOK {
		t.Fatalf("upsert status = %d, want 200; body=%s", code, body)
	}
	var flag store.FeatureFlag
	if err := json.Unmarshal([]byte(body), &flag); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !flag.Enabled || flag.RolloutPct != 50 || flag.TenantID != "acme" || flag.FlagKey != "sample" {
		t.Fatalf("flag = %+v", flag)
	}

	// The list shows the row.
	code, body = settingsRequest(t, srv, tok, http.MethodGet, "/api/admin/settings/flags", "")
	if code != http.StatusOK {
		t.Fatalf("list status = %d", code)
	}
	var page AdminFlagsResponse
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(page.Flags) != 1 || page.Flags[0].FlagKey != "sample" {
		t.Fatalf("flags = %+v", page.Flags)
	}

	// The toggle is audited as flag.update.
	events, err := st.ListAuditEvents(context.Background(), 10)
	if err != nil {
		t.Fatalf("audit list: %v", err)
	}
	found := false
	for _, ev := range events {
		if ev.Action == "flag.update" && ev.TargetID == "acme" {
			found = true
		}
	}
	if !found {
		t.Fatalf("no flag.update audit row in %+v", events)
	}

	// Out-of-range rollout is a 400; an unknown tenant is a 404.
	if code, _ := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/sample", `{"enabled":true,"rollout_pct":101}`); code != http.StatusBadRequest {
		t.Fatalf("rollout 101 status = %d, want 400", code)
	}
	if code, _ := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/ghost/sample", `{"enabled":true}`); code != http.StatusNotFound {
		t.Fatalf("unknown tenant status = %d, want 404", code)
	}
}

// The exit criterion's spine: resolveFeatureFlagsForSubmit
// resolves the tenant's enabled rows against the bucketed
// user hash, and the Job spec carries BOOP_FEATURE_FLAGS_JSON
// only when the set is non-empty.
func TestFeatureFlagResolution_SubmitStamp(t *testing.T) {
	srv, st, sessions := newSettingsFixture(t)
	tok, _ := settingsToken(t, sessions)

	// Toggle the flag on at 100%.
	if code, body := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/sample", `{"enabled":true,"rollout_pct":100}`); code != http.StatusOK {
		t.Fatalf("upsert: %d %s", code, body)
	}
	ctx := context.Background()

	// Bucket 41 (user 123441 % 100... user id 900001 → 1) —
	// 100% reaches every bucket.
	flags, err := st.ResolveFeatureFlags(ctx, "acme", "", 41)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if !flags["sample"] {
		t.Fatalf("resolved flags = %+v, want sample on", flags)
	}

	// A 50% rollout misses bucket 60+.
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", FlagKey: "sample", Enabled: true, RolloutPct: 50}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	flags, err = st.ResolveFeatureFlags(ctx, "acme", "", 60)
	if err != nil {
		t.Fatalf("resolve 60: %v", err)
	}
	if len(flags) != 0 {
		t.Fatalf("bucket 60 beyond rollout 50 resolved %+v", flags)
	}

	// A disabled flag never resolves.
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", FlagKey: "sample", Enabled: false, RolloutPct: 100}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	flags, err = st.ResolveFeatureFlags(ctx, "acme", "", 0)
	if err != nil || len(flags) != 0 {
		t.Fatalf("disabled flag resolved %+v (err %v)", flags, err)
	}

	// The submit-time helper marshals the map to the env
	// shape; unknown tenants / no flags resolve to "".
	h := &Handler{store: st, logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	if got := h.resolveFeatureFlagsForSubmit(ctx, "ghost", "", "", 0); got != "" {
		t.Fatalf("unknown tenant resolved %q", got)
	}
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", FlagKey: "sample", Enabled: true, RolloutPct: 100}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	got := h.resolveFeatureFlagsForSubmit(ctx, "acme", "", "", 900001)
	var parsed map[string]bool
	if err := json.Unmarshal([]byte(got), &parsed); err != nil {
		t.Fatalf("marshal shape: %v (%q)", err, got)
	}
	if !parsed["sample"] {
		t.Fatalf("env json = %q", got)
	}
}

// BOOP-354: the submit seam builds owner+"/"+repo and applies a repo
// override in one call — the join and the override-aware resolution
// together, which the store tests never cover (they pass a
// pre-joined "acme/boop" straight to ResolveFeatureFlags).
func TestFeatureFlagResolution_SubmitSeam_RepoOverride(t *testing.T) {
	_, st, _ := newSettingsFixture(t)
	ctx := context.Background()
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{TenantID: "acme", Owner: "acme", Name: "boop"}); err != nil {
		t.Fatalf("seed repo: %v", err)
	}
	// Tenant-wide on; a repo override that turns it off for acme/boop.
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", FlagKey: "sample", Enabled: true, RolloutPct: 100}); err != nil {
		t.Fatalf("tenant upsert: %v", err)
	}
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", RepoFullName: "acme/boop", FlagKey: "sample", Enabled: false, RolloutPct: 100}); err != nil {
		t.Fatalf("override upsert: %v", err)
	}
	h := &Handler{store: st, logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}

	// The join + override suppression: acme/boop resolves empty.
	if got := h.resolveFeatureFlagsForSubmit(ctx, "acme", "acme", "boop", 0); got != "" {
		t.Fatalf("repo-off override not suppressed through the seam: %q", got)
	}
	// A different repo still gets the tenant-wide on.
	got := h.resolveFeatureFlagsForSubmit(ctx, "acme", "acme", "other", 0)
	var parsed map[string]bool
	if err := json.Unmarshal([]byte(got), &parsed); err != nil || !parsed["sample"] {
		t.Fatalf("other repo resolve = %q (err %v)", got, err)
	}
	// A missing repo identity (empty owner or repo) falls back to
	// tenant-wide rather than mis-joining.
	got = h.resolveFeatureFlagsForSubmit(ctx, "acme", "", "", 0)
	if err := json.Unmarshal([]byte(got), &parsed); err != nil || !parsed["sample"] {
		t.Fatalf("empty-identity resolve = %q (err %v)", got, err)
	}
}

// BOOP-354: the DELETE route's tenant-wide branch (no repo_full_name)
// — the more common admin action — and its interaction with
// resolution.
func TestAdminFlagDelete_TenantWideBranch(t *testing.T) {
	srv, st, sessions := newSettingsFixture(t)
	tok, _ := settingsToken(t, sessions)
	ctx := context.Background()
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", FlagKey: "sample", Enabled: true, RolloutPct: 100}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if flags, err := st.ResolveFeatureFlags(ctx, "acme", "", 0); err != nil || !flags["sample"] {
		t.Fatalf("pre-delete resolve = %+v (err %v)", flags, err)
	}
	if code, _ := settingsRequest(t, srv, tok, http.MethodDelete, "/api/admin/settings/flags/acme/sample", ""); code != http.StatusOK {
		t.Fatalf("tenant-wide delete status = %d, want 200", code)
	}
	if flags, err := st.ResolveFeatureFlags(ctx, "acme", "", 0); err != nil || len(flags) != 0 {
		t.Fatalf("post-delete resolve = %+v (err %v)", flags, err)
	}
	if code, _ := settingsRequest(t, srv, tok, http.MethodDelete, "/api/admin/settings/flags/acme/sample", ""); code != http.StatusNotFound {
		t.Fatalf("double delete status = %d, want 404", code)
	}
	events, err := st.ListAuditEvents(ctx, 20)
	if err != nil {
		t.Fatalf("audit list: %v", err)
	}
	found := false
	for _, ev := range events {
		if ev.Action == "flag.delete" {
			found = true
			// The audit records the deleted row's shape so a
			// mistaken delete can be restored (BOOP-354 review).
			if !strings.Contains(ev.Details, `"enabled":true`) || !strings.Contains(ev.Details, `"rollout_pct":100`) {
				t.Fatalf("flag.delete details missing the deleted row's shape: %s", ev.Details)
			}
		}
	}
	if !found {
		t.Fatalf("no flag.delete audit row in %+v", events)
	}
}

// BOOP-354 review: the store rejects a repo scope that is not
// owner/name, so a slash-free value cannot become a dead override row
// the resolver's join can never match.
func TestUpsertFeatureFlag_RejectsSlashFreeRepo(t *testing.T) {
	_, st, _ := newSettingsFixture(t)
	ctx := context.Background()
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", RepoFullName: "boop", FlagKey: "sample", Enabled: true, RolloutPct: 100}); err == nil {
		t.Fatal("UpsertFeatureFlag accepted a slash-free repo_full_name")
	}
}

// BOOP-354 review: the ListRepoFeatureFlagOverrides filter
// combinations. The admin list passes both empty; the resolver passes
// both set; the tenant-scoped middle branch is covered here.
func TestListRepoFeatureFlagOverrides_TenantFilter(t *testing.T) {
	_, st, _ := newSettingsFixture(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "globex", DisplayName: "Globex", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	for _, f := range []store.FeatureFlag{
		{TenantID: "acme", RepoFullName: "acme/boop", FlagKey: "sample", Enabled: true, RolloutPct: 100},
		{TenantID: "globex", RepoFullName: "globex/app", FlagKey: "sample", Enabled: true, RolloutPct: 100},
	} {
		if _, err := st.UpsertFeatureFlag(ctx, f); err != nil {
			t.Fatalf("seed override: %v", err)
		}
	}
	if acme, err := st.ListRepoFeatureFlagOverrides(ctx, "acme", ""); err != nil || len(acme) != 1 || acme[0].RepoFullName != "acme/boop" {
		t.Fatalf("tenant filter = %+v (err %v)", acme, err)
	}
	if one, err := st.ListRepoFeatureFlagOverrides(ctx, "acme", "acme/boop"); err != nil || len(one) != 1 {
		t.Fatalf("repo filter = %+v (err %v)", one, err)
	}
	if all, err := st.ListRepoFeatureFlagOverrides(ctx, "", ""); err != nil || len(all) != 2 {
		t.Fatalf("unfiltered = %+v (err %v)", all, err)
	}
}

func settingsToken(t *testing.T, sessions *auth.SessionManager) (string, error) {
	t.Helper()
	return sessions.MintAdminSession("settings-admin")
}

func TestAdminAdmins_GrantListRevoke(t *testing.T) {
	srv, st, sessions := newSettingsFixture(t)
	tok, _ := settingsToken(t, sessions)

	// Grant by email (the placeholder-sub shape).
	code, body := settingsRequest(t, srv, tok, http.MethodPost, "/api/admin/settings/admins", `{"email":"ops@example.com","display_name":"Ops"}`)
	if code != http.StatusOK {
		t.Fatalf("grant status = %d, want 200; body=%s", code, body)
	}
	var admin store.PlatformAdmin
	if err := json.Unmarshal([]byte(body), &admin); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if admin.Email != "ops@example.com" || admin.OIDCSub != "email:ops@example.com" || admin.AddedBy == "" {
		t.Fatalf("admin row = %+v", admin)
	}
	// Grant with an explicit sub wins.
	if code, _ := settingsRequest(t, srv, tok, http.MethodPost, "/api/admin/settings/admins", `{"oidc_sub":"sub-9","email":"ada@example.com"}`); code != http.StatusOK {
		t.Fatalf("grant sub status = %d", code)
	}
	// Empty body is a 400.
	if code, _ := settingsRequest(t, srv, tok, http.MethodPost, "/api/admin/settings/admins", `{}`); code != http.StatusBadRequest {
		t.Fatalf("empty grant status = %d, want 400", code)
	}

	// The list shows both.
	code, body = settingsRequest(t, srv, tok, http.MethodGet, "/api/admin/settings/admins", "")
	if code != http.StatusOK {
		t.Fatalf("list status = %d", code)
	}
	var page AdminAdminsResponse
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(page.Admins) != 2 {
		t.Fatalf("admins = %+v", page.Admins)
	}

	// The grant + revoke rows are audited. The revoke echo
	// carries a JSON BOOLEAN (the spec's shape).
	code, body = settingsRequest(t, srv, tok, http.MethodDelete, "/api/admin/settings/admins/sub-9", "")
	if code != http.StatusOK {
		t.Fatalf("revoke status = %d", code)
	}
	var revokeEcho struct {
		OIDCSub string      `json:"oidc_sub"`
		Revoked bool        `json:"revoked"`
		Extra   interface{} `json:"-"`
	}
	if err := json.Unmarshal([]byte(body), &revokeEcho); err != nil {
		t.Fatalf("decode revoke echo: %v (%s)", err, body)
	}
	if !revokeEcho.Revoked || revokeEcho.OIDCSub != "sub-9" {
		t.Fatalf("revoke echo = %s, want {oidc_sub, revoked:true}", body)
	}
	if code, _ := settingsRequest(t, srv, tok, http.MethodDelete, "/api/admin/settings/admins/sub-9", ""); code != http.StatusNotFound {
		t.Fatalf("double revoke status = %d, want 404", code)
	}
	events, err := st.ListAuditEvents(context.Background(), 10)
	if err != nil {
		t.Fatalf("audit list: %v", err)
	}
	var granted, revoked bool
	for _, ev := range events {
		if ev.Action == "admin.grant" {
			granted = true
		}
		if ev.Action == "admin.revoke" {
			revoked = true
		}
	}
	if !granted || !revoked {
		t.Fatalf("audit rows missing: grant=%v revoke=%v in %+v", granted, revoked, events)
	}
}

func TestAdminModelMix_Aggregation(t *testing.T) {
	srv, st, sessions := newSettingsFixture(t)
	tok, _ := settingsToken(t, sessions)
	ctx := context.Background()
	base := time.Now().UTC().Add(-time.Hour)
	for _, tr := range []struct {
		id, model string
		status    store.RunStatus
		cost      float64
	}{
		{"boop-acme-boop-1-aaaaaaa", "claude-opus-4", store.StatusSucceeded, 0.42},
		{"boop-acme-boop-2-bbbbbbb", "claude-opus-4", store.StatusFailed, 0.11},
		{"boop-acme-boop-3-ccccccc", "gpt-5-mini", store.StatusSucceeded, 0.01},
	} {
		run := store.Run{
			ID: tr.id, Owner: "acme", Repo: "boop", PRNumber: 1,
			CommitSHA: "aaaaaaa", Status: tr.status, StartedAt: base, TenantID: "acme",
		}
		if _, err := st.UpsertRun(ctx, run); err != nil {
			t.Fatalf("seed run: %v", err)
		}
		if err := st.RecordTelemetry(ctx, store.Telemetry{
			RunID: tr.id, Model: tr.model, CostUSD: tr.cost,
		}); err != nil {
			t.Fatalf("seed telemetry: %v", err)
		}
	}

	code, body := settingsRequest(t, srv, tok, http.MethodGet, "/api/admin/metrics/models", "")
	if code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", code, body)
	}
	var got AdminModelMixResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Bucket != "model" || len(got.Buckets) != 2 {
		t.Fatalf("mix = %+v", got)
	}
	if got.Buckets[0].Model != "claude-opus-4" || got.Buckets[0].Runs != 2 {
		t.Fatalf("top model = %+v, want claude-opus-4 with 2 runs", got.Buckets[0])
	}
	if got.Buckets[0].Cost < 0.52 || got.Buckets[0].Cost > 0.54 {
		t.Fatalf("cost = %v, want ~0.53", got.Buckets[0].Cost)
	}
	// A bad from param is a 400.
	if code, _ = settingsRequest(t, srv, tok, http.MethodGet, "/api/admin/metrics/models?from=nonsense", ""); code != http.StatusBadRequest {
		t.Fatalf("bad from status = %d, want 400", code)
	}
}

func TestAdminSecretRotation_FingerprintsOnly(t *testing.T) {
	srv, _, sessions := newSettingsFixture(t)
	tok, _ := settingsToken(t, sessions)

	code, body := settingsRequest(t, srv, tok, http.MethodGet, "/api/admin/settings/secret-rotation", "")
	if code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", code, body)
	}
	var got AdminSecretRotationResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Secrets) == 0 {
		t.Fatalf("secrets = %+v", got.Secrets)
	}
	for _, s := range got.Secrets {
		// No secret bytes: every value must be a fingerprint
		// prefix or empty, and never a plausible secret
		// length.
		if s.Fingerprint != "" && (!strings.HasPrefix(s.Fingerprint, "sha256:") || len(s.Fingerprint) > 80) {
			t.Fatalf("suspicious fingerprint on %s: %q", s.Name, s.Fingerprint)
		}
	}
	var sessionEntry *SecretRotationEntry
	for i := range got.Secrets {
		if got.Secrets[i].Name == "BOOP_SESSION_JWT_SECRET" {
			sessionEntry = &got.Secrets[i]
		}
	}
	if sessionEntry == nil {
		t.Fatal("no BOOP_SESSION_JWT_SECRET row")
	}
	if sessionEntry.Configured {
		t.Fatal("the fixture sets no env secrets; configured should be false")
	}
}

// BOOP-45 D2: RUNNER_TOKEN stays listed (the rerun
// endpoint still reads it through 289e's deprecation
// window) but is flagged deprecated; the deleted
// BOOP_DASHBOARD_TOKEN row must not come back.
func TestAdminSecretRotation_RunnerTokenDeprecated(t *testing.T) {
	srv, _, sessions := newSettingsFixture(t)
	tok, _ := settingsToken(t, sessions)
	t.Setenv("RUNNER_TOKEN", "legacy-runner-token")

	code, body := settingsRequest(t, srv, tok, http.MethodGet, "/api/admin/settings/secret-rotation", "")
	if code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", code, body)
	}
	var got AdminSecretRotationResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	var runner *SecretRotationEntry
	for i := range got.Secrets {
		if got.Secrets[i].Name == "BOOP_DASHBOARD_TOKEN" {
			t.Fatal("BOOP_DASHBOARD_TOKEN row is dead; the /dashboard/* gate went away with BOOP-45")
		}
		if got.Secrets[i].Name == "RUNNER_TOKEN" {
			runner = &got.Secrets[i]
		}
	}
	if runner == nil {
		t.Fatal("RUNNER_TOKEN row missing (kept for the rerun gate until BOOP-23)")
	}
	if !runner.Deprecated {
		t.Fatal("RUNNER_TOKEN must be marked deprecated (BOOP-45 D2)")
	}
	if !runner.Configured {
		t.Fatal("RUNNER_TOKEN was set via t.Setenv; configured should be true")
	}
}

// BOOP-44 D1 end-to-end (the exit criterion): toggle a
// flag → the NEXT Job's spec carries the resolved set in
// BOOP_FEATURE_FLAGS_JSON; a disabled flag emits no env var.
func TestFeatureFlag_NextJobCarriesResolvedSet(t *testing.T) {
	_, st, _ := newSettingsFixture(t)
	ctx := context.Background()
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", FlagKey: "sample", Enabled: true, RolloutPct: 100}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	// The same resolution the submit path runs (bucket 0 —
	// legacy-path runs have no user id).
	flags, err := st.ResolveFeatureFlags(ctx, "acme", "", 0)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	raw, err := json.Marshal(flags)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	job, err := buildJob(templateVars{
		Owner: "acme", Repo: "boop", Number: "1", SHA: "aaaaaaa", SHA7: "aaaaaa",
		BaseRef: "main", Image: "ghcr.io/qubitquilt/boop-runner:dev",
		ReviewNumber: "1", JobName: "boop-acme-boop-1-aaaaaaa",
		DashboardURL: "http://x", JobTokenSecret: "test-job-token-secret",
		InstallationID: "1",
		FeatureFlags:   string(raw),
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	var envVal string
	for _, c := range job.Spec.Template.Spec.Containers {
		for _, e := range c.Env {
			if e.Name == "BOOP_FEATURE_FLAGS_JSON" {
				envVal = e.Value
			}
		}
	}
	if envVal == "" {
		t.Fatal("BOOP_FEATURE_FLAGS_JSON not set on the Job")
	}
	var parsed map[string]bool
	if err := json.Unmarshal([]byte(envVal), &parsed); err != nil {
		t.Fatalf("env value not a flag map: %v (%q)", err, envVal)
	}
	if !parsed["sample"] {
		t.Fatalf("env value = %q, want sample:true", envVal)
	}

	// A disabled flag resolves to nothing — no env var at all.
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", FlagKey: "sample", Enabled: false, RolloutPct: 100}); err != nil {
		t.Fatalf("upsert 2: %v", err)
	}
	job2, err := buildJob(templateVars{
		Owner: "acme", Repo: "boop", Number: "1", SHA: "aaaaaaa", SHA7: "aaaaaa",
		BaseRef: "main", Image: "ghcr.io/qubitquilt/boop-runner:dev",
		ReviewNumber: "1", JobName: "boop-acme-boop-1-aaaaaaa",
		DashboardURL: "http://x", JobTokenSecret: "test-job-token-secret",
		InstallationID: "1",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob 2: %v", err)
	}
	for _, c := range job2.Spec.Template.Spec.Containers {
		for _, e := range c.Env {
			if e.Name == "BOOP_FEATURE_FLAGS_JSON" {
				t.Fatalf("disabled flag emitted %s=%q", e.Name, e.Value)
			}
		}
	}
}

// BOOP-354: a repo override carries its own decision, replaces
// the tenant-wide row for that repo (including an explicit off),
// is visible in the list with the runner's known keys, and
// deleting it falls back to the tenant row.
func TestAdminFlags_RepoOverrideAndDelete(t *testing.T) {
	srv, st, sessions := newSettingsFixture(t)
	tok, _ := settingsToken(t, sessions)
	ctx := context.Background()
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{TenantID: "acme", Owner: "acme", Name: "boop"}); err != nil {
		t.Fatalf("seed repo: %v", err)
	}

	// Tenant-wide on.
	if code, body := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/sample", `{"enabled":true,"rollout_pct":100}`); code != http.StatusOK {
		t.Fatalf("tenant upsert: %d %s", code, body)
	}
	// Repo override that turns it OFF for acme/boop.
	code, body := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/sample", `{"enabled":false,"rollout_pct":100,"repo_full_name":"acme/boop"}`)
	if code != http.StatusOK {
		t.Fatalf("repo upsert: %d %s", code, body)
	}
	var flag store.FeatureFlag
	if err := json.Unmarshal([]byte(body), &flag); err != nil || flag.RepoFullName != "acme/boop" {
		t.Fatalf("repo flag = %+v (err %v)", flag, err)
	}

	// Resolution: the override suppresses the tenant-wide on for
	// that repo; another repo still inherits it.
	flags, err := st.ResolveFeatureFlags(ctx, "acme", "acme/boop", 0)
	if err != nil || flags["sample"] {
		t.Fatalf("repo override did not suppress: %+v (err %v)", flags, err)
	}
	flags, err = st.ResolveFeatureFlags(ctx, "acme", "acme/other", 0)
	if err != nil || !flags["sample"] {
		t.Fatalf("other repo did not inherit: %+v (err %v)", flags, err)
	}

	// The list shows both rows plus the runner's known keys.
	_, body = settingsRequest(t, srv, tok, http.MethodGet, "/api/admin/settings/flags", "")
	var page AdminFlagsResponse
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(page.Flags) != 2 {
		t.Fatalf("flags = %+v, want tenant + repo rows", page.Flags)
	}
	if len(page.KnownKeys) != len(runnerFeatureFlagKeys) || page.KnownKeys[0] != runnerFeatureFlagKeys[0] {
		t.Fatalf("known_keys = %+v, want %+v", page.KnownKeys, runnerFeatureFlagKeys)
	}

	// Delete the override — the tenant-wide on applies again.
	// The repo travels in the query (owner/name has a slash).
	if code, _ := settingsRequest(t, srv, tok, http.MethodDelete, "/api/admin/settings/flags/acme/sample?repo_full_name=acme%2Fboop", ""); code != http.StatusOK {
		t.Fatalf("delete override status = %d", code)
	}
	flags, err = st.ResolveFeatureFlags(ctx, "acme", "acme/boop", 0)
	if err != nil || !flags["sample"] {
		t.Fatalf("override delete did not fall back: %+v (err %v)", flags, err)
	}
	if code, _ := settingsRequest(t, srv, tok, http.MethodDelete, "/api/admin/settings/flags/acme/sample?repo_full_name=acme%2Fboop", ""); code != http.StatusNotFound {
		t.Fatalf("double delete status = %d, want 404", code)
	}

	// The delete is audited as flag.delete.
	events, err := st.ListAuditEvents(ctx, 20)
	if err != nil {
		t.Fatalf("audit list: %v", err)
	}
	found := false
	for _, ev := range events {
		if ev.Action == "flag.delete" {
			found = true
		}
	}
	if !found {
		t.Fatalf("no flag.delete audit row in %+v", events)
	}
}

// BOOP-354 decision 6: a repo override must name a repo the
// tenant actually has.
func TestAdminFlag_RepoValidation(t *testing.T) {
	srv, _, sessions := newSettingsFixture(t)
	tok, _ := settingsToken(t, sessions)
	if code, body := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/sample", `{"enabled":true,"repo_full_name":"ghost/nope"}`); code != http.StatusBadRequest {
		t.Fatalf("unknown repo status = %d, want 400; body=%s", code, body)
	}
	if code, _ := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/sample", `{"enabled":true,"repo_full_name":"boop"}`); code != http.StatusBadRequest {
		t.Fatalf("malformed repo status = %d, want 400", code)
	}
}

// BOOP-354: the resolver's two remaining branches — a repo
// override that turns a key ON with no tenant row, and one that
// is enabled but whose rollout misses the bucket (suppressing a
// tenant-wide on for that repo only).
func TestFeatureFlagResolution_RepoOverrideBranches(t *testing.T) {
	srv, st, sessions := newSettingsFixture(t)
	tok, _ := settingsToken(t, sessions)
	ctx := context.Background()
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{TenantID: "acme", Owner: "acme", Name: "boop"}); err != nil {
		t.Fatalf("seed repo: %v", err)
	}

	// (a) Repo override turns a key ON when there is no tenant row.
	if code, body := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/code_graph", `{"enabled":true,"rollout_pct":100,"repo_full_name":"acme/boop"}`); code != http.StatusOK {
		t.Fatalf("override upsert: %d %s", code, body)
	}
	flags, err := st.ResolveFeatureFlags(ctx, "acme", "acme/boop", 0)
	if err != nil || !flags["code_graph"] {
		t.Fatalf("repo override did not turn key on: %+v (err %v)", flags, err)
	}
	// A repo with no override does not get it.
	flags, err = st.ResolveFeatureFlags(ctx, "acme", "acme/other", 0)
	if err != nil || flags["code_graph"] {
		t.Fatalf("key leaked to a repo with no override: %+v (err %v)", flags, err)
	}

	// (b) Repo override enabled but rollout misses the bucket
	// suppresses a tenant-wide on for that repo only.
	if code, body := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/sample", `{"enabled":true,"rollout_pct":100}`); code != http.StatusOK {
		t.Fatalf("tenant upsert: %d %s", code, body)
	}
	if code, body := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/sample", `{"enabled":true,"rollout_pct":40,"repo_full_name":"acme/boop"}`); code != http.StatusOK {
		t.Fatalf("override upsert: %d %s", code, body)
	}
	if flags, err = st.ResolveFeatureFlags(ctx, "acme", "acme/boop", 60); err != nil || flags["sample"] {
		t.Fatalf("override rollout miss did not suppress: %+v (err %v)", flags, err)
	}
	if flags, err = st.ResolveFeatureFlags(ctx, "acme", "acme/boop", 10); err != nil || !flags["sample"] {
		t.Fatalf("override rollout hit did not resolve on: %+v (err %v)", flags, err)
	}
	if flags, err = st.ResolveFeatureFlags(ctx, "acme", "acme/other", 60); err != nil || !flags["sample"] {
		t.Fatalf("tenant-wide rollback broken for another repo: %+v (err %v)", flags, err)
	}
}

// BOOP-354 review: ResolveFeatureFlags composes a tenant-wide read and
// a per-repo override read. A scope-plumbing regression could leak
// another tenant's override for the same owner/name — pinned by
// seeding the same repo under two tenants with opposite decisions.
func TestFeatureFlagResolution_NoCrossTenantOverrideLeak(t *testing.T) {
	_, st, _ := newSettingsFixture(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "globex", DisplayName: "Globex", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	// Same owner/name under both tenants: acme's override is OFF,
	// globex's is ON.
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", RepoFullName: "acme/boop", FlagKey: "sample", Enabled: false, RolloutPct: 100}); err != nil {
		t.Fatalf("acme override: %v", err)
	}
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "globex", RepoFullName: "acme/boop", FlagKey: "sample", Enabled: true, RolloutPct: 100}); err != nil {
		t.Fatalf("globex override: %v", err)
	}
	if flags, err := st.ResolveFeatureFlags(ctx, "acme", "acme/boop", 0); err != nil || flags["sample"] {
		t.Fatalf("acme resolve leaked globex's override: %+v (err %v)", flags, err)
	}
	if flags, err := st.ResolveFeatureFlags(ctx, "globex", "acme/boop", 0); err != nil || !flags["sample"] {
		t.Fatalf("globex resolve = %+v (err %v)", flags, err)
	}
}

// BOOP-354 review: the resolver buckets by the run's user hash, so a
// user outside a rollout's cohort does not get the flag. That is the
// property the rerun must preserve by resolving in the ORIGINAL run's
// cohort instead of bucket 0 (which would put every rerun inside every
// rollout).
func TestFeatureFlagResolution_CohortBucketing(t *testing.T) {
	_, st, _ := newSettingsFixture(t)
	ctx := context.Background()
	if _, err := st.UpsertFeatureFlag(ctx, store.FeatureFlag{TenantID: "acme", FlagKey: "sample", Enabled: true, RolloutPct: 40}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	h := &Handler{store: st, logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	// userID 900077 -> bucket 77, outside the 40% rollout.
	if got := h.resolveFeatureFlagsForSubmit(ctx, "acme", "", "", 900077); got != "" {
		t.Fatalf("bucket 77 resolved %q, want off at rollout 40", got)
	}
	// absent/legacy user -> bucket 0 -> inside the rollout.
	if got := h.resolveFeatureFlagsForSubmit(ctx, "acme", "", "", 0); got == "" {
		t.Fatal("bucket 0 resolved empty, want on at rollout 40")
	}
}

// BOOP-354 review: repo identity is case-sensitive against
// tenant_repos, so a request whose casing does not match is rejected
// rather than stored as a dead override the resolver's join would
// never match.
func TestAdminFlagUpsert_RepoCaseMustMatch(t *testing.T) {
	srv, st, sessions := newSettingsFixture(t)
	tok, _ := settingsToken(t, sessions)
	ctx := context.Background()
	if _, err := st.UpsertTenantRepo(ctx, store.TenantRepo{TenantID: "acme", Owner: "acme", Name: "boop"}); err != nil {
		t.Fatalf("seed repo: %v", err)
	}
	if code, body := settingsRequest(t, srv, tok, http.MethodPut, "/api/admin/settings/flags/acme/sample", `{"enabled":true,"repo_full_name":"ACME/boop"}`); code != http.StatusBadRequest {
		t.Fatalf("mixed-case repo status = %d, want 400; body=%s", code, body)
	}
}
