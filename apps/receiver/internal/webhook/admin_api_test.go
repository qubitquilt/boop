package webhook

// BOOP-32: the admin API surface end-to-end, composed the
// way main.go wires it — RequireSession outermost,
// RequirePlatformAdmin inside. A non-admin GET gets 403;
// the audit endpoint returns rows ordered by occurred_at
// desc; the admin config override PATCH writes an
// `admin.config.<field>.override` audit row distinct from
// `config.<field>.update`.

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

// newAdminAPIFixture wires a real store + webhook handler
// + auth middlewares for the admin surface. Actors: 4242
// (acme admin/member), 9090 (platform admin, no tenants),
// 777 (plain acme member).
func newAdminAPIFixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	// BOOP-48: the persona override FKs persona_id, so the
	// fixture seeds the persona rows.
	if err := st.SeedPersonas(ctx, map[string][]byte{
		"direct": []byte(`{"name":"Boop","addendum_slots":{"notes":true}}`),
	}); err != nil {
		t.Fatalf("seed personas: %v", err)
	}
	for _, tc := range []struct{ id, name string }{
		{"acme", "Acme Corp"},
		{"other", "Other Inc"},
	} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{ID: tc.id, DisplayName: tc.name, Plan: store.PlanTeam, StorageQuotaGB: 10}); err != nil {
			t.Fatalf("seed tenant %s: %v", tc.id, err)
		}
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed membership: %v", err)
	}
	// Anchor the seeds to a point that is inside TODAY
	// (UTC) no matter what wall-clock hour the test runs
	// at: "now - N hours" crosses UTC midnight when the
	// suite runs in the first hours of the day, which
	// demoted the runs to yesterday and flipped the
	// runs_today assertion (seen 2026-09-22, 02:03 UTC,
	// and again 2026-10-06, 00:02 UTC). The audit
	// timestamps ride the same anchor so their ordering
	// (occurred_at desc) stays intact.
	now := time.Now().UTC()
	todayMidnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	base := todayMidnight.Add(8 * time.Hour)
	if base.After(now) {
		// The suite is running within the first 8 hours
		// of the UTC day: step back to 03:00 UTC, which
		// is inside today and comfortably in the past
		// unless the suite starts before 03:00 — in that
		// corner the clock itself provides the past.
		base = todayMidnight.Add(3 * time.Hour)
		if base.After(now) {
			base = now.Add(-time.Minute)
			// Within the first minute of the day that
			// step-back is still yesterday: clamp to
			// midnight so both runs stay inside today's
			// AND "now"-bounded windows.
			if base.Before(todayMidnight) {
				base = todayMidnight
			}
		}
	}
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-boop-1-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1,
		CommitSHA: "aaaaaaa", BaseRef: "main", ReviewNumber: 1, InstallationID: 1,
		Status: store.StatusSucceeded, StartedAt: base, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-boop-2-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 2,
		CommitSHA: "bbbbbbb", BaseRef: "main", ReviewNumber: 1, InstallationID: 1,
		Status: store.StatusFailed, StartedAt: clampToToday(base.Add(-time.Hour)), TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed failed run: %v", err)
	}
	for _, ev := range []store.AuditEvent{
		{Action: "config.persona.update", Actor: "github:4242", TargetID: "acme", OccurredAt: base.Add(time.Minute), Details: `{"field":"persona"}`},
		{Action: "feedback.create", Actor: "github:4242", TargetID: "boop-acme-boop-1-aaaaaaa", OccurredAt: base.Add(2 * time.Minute), Details: `{"rating":4}`},
		{Action: "rerun.create", Actor: "github:4242", TargetID: "boop-acme-boop-2-bbbbbbb", OccurredAt: base.Add(3 * time.Minute), Details: `{"run":"boop-acme-boop-1-aaaaaaa"}`},
	} {
		if _, err := st.RecordAuditEvent(ctx, ev); err != nil {
			t.Fatalf("seed audit %s: %v", ev.Action, err)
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
	mux.HandleFunc("GET /api/admin/metrics", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminMetricsKpi)))
	mux.HandleFunc("GET /api/admin/metrics/series", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminMetricsSeries)))
	mux.HandleFunc("GET /api/admin/metrics/by-tenant", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminMetricsByTenant)))
	mux.HandleFunc("GET /api/admin/audit", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminAudit)))
	mux.HandleFunc("GET /api/admin/billing", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminBilling)))
	mux.HandleFunc("GET /api/admin/tenants", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminTenantList)))
	mux.HandleFunc("GET /api/admin/tenants/{id}/config", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminGetTenantConfig)))
	mux.HandleFunc("PATCH /api/admin/tenants/{id}/config/{field}", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminPatchTenantConfigField)))
	mux.HandleFunc("POST /api/admin/tenants/{id}/pause", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminTenantPause)))
	mux.HandleFunc("POST /api/admin/tenants/{id}/resume", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminTenantResume)))

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

// platformAdminToken mints a session JWT for the
// platform-admin id (9090). The claim is stamped by Sign
// from the configured allow list.
func platformAdminToken(t *testing.T, sessions *auth.SessionManager) string {
	t.Helper()
	claims := auth.SessionClaims{}
	claims.Subject = "9090"
	tok, err := sessions.Sign(&claims)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	return tok
}

func adminAPIPost(t *testing.T, srv *httptest.Server, tok, path, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if tok != "" {
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	return resp.StatusCode, string(raw)
}

func adminAPIPatch(t *testing.T, srv *httptest.Server, tok, path, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPatch, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if tok != "" {
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tok})
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	return resp.StatusCode, string(raw)
}

// TestAdminAPI_KpiBlock is the 275a exit criterion: a
// platform admin GETs the KPI block; a non-admin gets 403.
func TestAdminAPI_KpiBlock(t *testing.T) {
	srv, _ := newAdminAPIFixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	sessions.SetPlatformAdminIDs([]int64{9090})
	pa := platformAdminToken(t, sessions)

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/metrics")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", code, body)
	}
	var got store.PlatformKPIBlock
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.ActiveTenants != 2 {
		t.Errorf("active_tenants = %d, want 2", got.ActiveTenants)
	}
	if got.RunsToday != 2 {
		t.Errorf("runs_today = %d, want 2", got.RunsToday)
	}
	// One succeeded / two total over the 30-day window.
	wantRate := 0.5
	if got.SuccessRate < wantRate-0.0001 || got.SuccessRate > wantRate+0.0001 {
		t.Errorf("success_rate = %v, want 0.5", got.SuccessRate)
	}
	// Two team tenants at $100 list = $200 MRR.
	if got.MRR != 200 {
		t.Errorf("mrr = %d, want 200", got.MRR)
	}
	// 50% success vs a 95% SLO is bbelow budget: pinned 0.
	if got.ErrorBudgetPct != 0 {
		t.Errorf("error_budget_pct = %v, want 0", got.ErrorBudgetPct)
	}

	// Non-admin is 403 (the session exists; the claim does
	// not carry platform_admin).
	claims := auth.SessionClaims{}
	claims.Subject = "4242"
	for _, tok := range []string{func() string { t2, _ := sessions.Sign(&claims); return t2 }()} {
		code, _ := tenantAPIGet(t, srv, tok, "/api/admin/metrics")
		if code != http.StatusForbidden {
			t.Errorf("member status = %d, want 403", code)
		}
	}
}

// TestAdminAPI_SeriesAndByTenant covers 275b + 275c: the
// series carries hour/day/week buckets and byok_pct
// bounds; the leaderboard sorts by the requested key.
func TestAdminAPI_SeriesAndByTenant(t *testing.T) {
	srv, st := newAdminAPIFixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	sessions.SetPlatformAdminIDs([]int64{9090})
	pa := platformAdminToken(t, sessions)
	ctx := context.Background()

	// Telemetry for the succeeded run so cost + byok land.
	if err := st.RecordTelemetry(ctx, store.Telemetry{
		RunID: "boop-acme-boop-1-aaaaaaa", Model: "claude", CostUSD: 1.5, IsByok: true,
		RecordedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("seed telemetry: %v", err)
	}
	_ = fmt.Sprint

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/metrics/series?bucket=hour")
	if code != http.StatusOK {
		t.Fatalf("series status = %d; body=%s", code, body)
	}
	var series AdminMetricsSeriesResponse
	if err := json.Unmarshal([]byte(body), &series); err != nil {
		t.Fatalf("decode series: %v", err)
	}
	if series.BucketSize != "hour" || len(series.Points) == 0 {
		t.Fatalf("series = %+v", series)
	}
	var byok float64
	for _, p := range series.Points {
		if p.ByokPct < 0 || p.ByokPct > 100 {
			t.Errorf("byok_pct = %v, out of bounds", p.ByokPct)
		}
		byok += p.ByokPct
	}
	if byok == 0 {
		t.Errorf("byok_pct never surfaced the seeded BYOK run")
	}

	code, body = tenantAPIGet(t, srv, pa, "/api/admin/metrics/series?bucket=lunar")
	if code != http.StatusBadRequest {
		t.Errorf("series invalid bucket: status = %d, want 400", code)
	}

	code, body = tenantAPIGet(t, srv, pa, "/api/admin/metrics/by-tenant?sort=cost")
	if code != http.StatusOK {
		t.Fatalf("by-tenant status = %d; body=%s", code, body)
	}
	var byTenant AdminMetricsByTenantResponse
	if err := json.Unmarshal([]byte(body), &byTenant); err != nil {
		t.Fatalf("decode by-tenant: %v", err)
	}
	if len(byTenant.Tenants) != 2 {
		t.Fatalf("by-tenant rows = %d, want 2", len(byTenant.Tenants))
	}
	if byTenant.Tenants[0].TenantID != "acme" || byTenant.Tenants[0].Runs != 2 {
		t.Errorf("leaderboard head = %+v, want acme with 2 runs", byTenant.Tenants[0])
	}
	if code, body := tenantAPIGet(t, srv, pa, "/api/admin/metrics/by-tenant?sort=planets"); code != http.StatusBadRequest {
		t.Errorf("by-tenant invalid sort: status = %d, body=%s", code, body)
	}
}

// TestAdminAPI_AuditFiltersOrdering covers 275d: the bulk
// read is ordered occurred_at desc, honors the filters,
// cursor-paginates, and 400s unknown target_type values.
func TestAdminAPI_AuditFiltersOrdering(t *testing.T) {
	srv, _ := newAdminAPIFixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	sessions.SetPlatformAdminIDs([]int64{9090})
	pa := platformAdminToken(t, sessions)

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/audit")
	if code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", code, body)
	}
	var page store.PlatformAuditPage
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(page.Events) != 3 {
		t.Fatalf("events = %d, want 3", len(page.Events))
	}
	// Ordered desc: rerun (latest) first.
	if page.Events[0].Action != "rerun.create" {
		t.Errorf("head = %q, want rerun.create", page.Events[0].Action)
	}
	if page.Events[0].TargetType != "rerun" {
		t.Errorf("target_type = %q, want rerun", page.Events[0].TargetType)
	}

	// Filter by exact action.
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/audit?action=feedback.create")
	if code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(page.Events) != 1 || page.Events[0].Action != "feedback.create" {
		t.Errorf("action filter = %+v", page.Events)
	}

	// Filter by target_type (the action prefix).
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/audit?target_type=config")
	if code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", code, body)
	}
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(page.Events) != 1 || page.Events[0].Action != "config.persona.update" {
		t.Errorf("target_type filter = %+v", page.Events)
	}

	// The `provision` namespace is accepted and filters provision.* rows.
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/audit?target_type=provision")
	if code != http.StatusOK {
		t.Fatalf("provision target_type: status = %d; body=%s", code, body)
	}
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(page.Events) != 0 {
		t.Errorf("provision target_type filter = %+v", page.Events)
	}
	if !store.ValidAuditTargetType("provision") {
		t.Error("ValidAuditTargetType must accept provision")
	}

	// Unknown target_type → 400 naming the full accepted vocabulary.
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/audit?target_type=galaxy")
	if code != http.StatusBadRequest ||
		!strings.Contains(body, "must be one of: config, feedback, rerun, install, tenant, platform, provision") {
		t.Errorf("unknown target_type: status = %d, body=%s", code, body)
	}

	// Cursor pagination: limit=1 → one row + next cursor;
	// the second page's head is older than the first's.
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/audit?limit=1")
	if code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	var first store.PlatformAuditPage
	if err := json.Unmarshal([]byte(body), &first); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(first.Events) != 1 || first.NextCursor == "" {
		t.Fatalf("page1 = %+v, cursor=%q", first.Events, first.NextCursor)
	}
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/audit?limit=1&cursor="+first.NextCursor)
	if code != http.StatusOK {
		t.Fatalf("page2 status = %d; body=%s", code, body)
	}
	var second store.PlatformAuditPage
	if err := json.Unmarshal([]byte(body), &second); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(second.Events) != 1 || !second.Events[0].OccurredAt.Before(first.Events[0].OccurredAt) {
		t.Errorf("page2 head = %+v, want older than page1 head", second.Events[0])
	}
}

// TestAdminAPI_ConfigOverride covers 275f: the admin GET
// reuses the tenant-side shape; the PATCH applies a
// platform override and writes the distinct
// `admin.config.<field>.override` audit row with the
// override_reason, NOT the tenant-side update action.
func TestAdminAPI_ConfigOverride(t *testing.T) {
	srv, st := newAdminAPIFixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	sessions.SetPlatformAdminIDs([]int64{9090})
	pa := platformAdminToken(t, sessions)
	ctx := context.Background()

	// Seed the canonical config row so the GET has data.
	if _, err := st.UpsertTenantConfig(ctx, store.DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/tenants/acme/config")
	if code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", code, body)
	}
	var cfg store.TenantConfig
	if err := json.Unmarshal([]byte(body), &cfg); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if cfg.TenantID != "acme" {
		t.Errorf("config tenant = %q, want acme", cfg.TenantID)
	}

	// Happy path: {doc, override_reason}. BOOP-48: the
	// persona doc is the combined {persona_id, persona_addendum}.
	good := `{"doc":{"persona_id":"direct","persona_addendum":{"notes":"operator override"}},"override_reason":"emergency restore"}`
	code, body = adminAPIPatchConfig(t, srv, pa, "acme", "persona", good)
	if code != http.StatusOK {
		t.Fatalf("patch status = %d; body=%s", code, body)
	}
	if err := json.Unmarshal([]byte(body), &cfg); err != nil {
		t.Fatalf("decode patched config: %v", err)
	}

	// Missing override_reason -> 422.
	code, _ = adminAPIPatchConfig(t, srv, pa, "acme", "persona", `{"doc":{}}`)
	if code != http.StatusUnprocessableEntity {
		t.Errorf("no-reason patch status = %d, want 422", code)
	}

	// Invalid field document -> 422 with field + reason.
	code, body = adminAPIPatchConfig(t, srv, pa, "acme", "persona", `{"doc":"not an object","override_reason":"x"}`)
	if code != http.StatusUnprocessableEntity || !strings.Contains(body, "persona") {
		t.Errorf("invalid doc: status = %d, body=%s", code, body)
	}

	// Distinct audit tag vs the tenant-side update action.
	// BOOP-341 tightened the custom_skills entry shape, so this
	// fixture is a v2 lens: a prompt is required and unknown keys
	// are rejected.
	if _, err := st.PatchTenantConfigField(ctx, "acme", store.TenantConfigField("custom_skills"), json.RawMessage(`[{"name":"x","prompt":"p"}]`), "github:4242", "10.0.0.1"); err != nil {
		t.Fatalf("tenant-side patch: %v", err)
	}
	events, err := st.ListAuditEvents(ctx, 10)
	if err != nil {
		t.Fatalf("audit list: %v", err)
	}
	sawOverride := false
	for _, ev := range events {
		if ev.Action == "admin.config.persona.override" {
			sawOverride = true
			var details map[string]any
			if err := json.Unmarshal([]byte(ev.Details), &details); err != nil {
				t.Fatalf("decode audit details: %v", err)
			}
			if details["override_reason"] != "emergency restore" {
				t.Errorf("override_reason = %v, missing from audit details", details["override_reason"])
			}
		}
	}
	if !sawOverride {
		t.Errorf("no admin.config.persona.override audit row; actions = %v", auditActions(events))
	}
}

func auditActions(events []store.AuditEvent) []string {
	out := make([]string, 0, len(events))
	for _, ev := range events {
		out = append(out, ev.Action)
	}
	return out
}

// TestAdminAPI_BillingAndTenantManagement covers 275e +
// 275g: the billing overview (stubbed Stripe), the filtered
// tenant list, and the pause/resume round trip with audit
// rows.
func TestAdminAPI_BillingAndTenantManagement(t *testing.T) {
	srv, st := newAdminAPIFixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	sessions.SetPlatformAdminIDs([]int64{9090})
	pa := platformAdminToken(t, sessions)
	ctx := context.Background()

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/billing")
	if code != http.StatusOK {
		t.Fatalf("billing status = %d; body=%s", code, body)
	}
	var billing AdminBillingResponse
	if err := json.Unmarshal([]byte(body), &billing); err != nil {
		t.Fatalf("decode billing: %v", err)
	}
	if len(billing.Tenants) != 2 {
		t.Fatalf("billing tenants = %d, want 2", len(billing.Tenants))
	}
	row := billing.Tenants[0]
	if row.Plan != string(store.PlanTeam) || row.MonthlyPriceUSD != 100 {
		t.Errorf("billing row = %+v", row)
	}
	if row.StripeStatus != "stubbed" {
		t.Errorf("stripe status = %q, want the stub marker", row.StripeStatus)
	}
	if strings.Contains(body, `"daily_review_limit"`) {
		t.Errorf("billing exposes the deprecated daily limit: %s", body)
	}

	// Tenant list, filtered.
	code, body = tenantAPIGet(t, srv, pa, "/api/admin/tenants?q=Other")
	if code != http.StatusOK {
		t.Fatalf("tenants status = %d", code)
	}
	var page store.PlatformTenantPage
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(page.Tenants) != 1 || page.Tenants[0].ID != "other" {
		t.Errorf("filtered page = %+v", page.Tenants)
	}

	// Pause then resume, auditing each.
	code, body = adminAPIPost(t, srv, pa, "/api/admin/tenants/acme/pause", `{}`)
	if code != http.StatusOK {
		t.Fatalf("pause status = %d; body=%s", code, body)
	}
	tRow, err := st.GetTenant(ctx, "acme")
	if err != nil || !tRow.Paused {
		t.Errorf("paused state = %v, err=%v", tRow.Paused, err)
	}
	code, _ = adminAPIPost(t, srv, pa, "/api/admin/tenants/acme/resume", `{}`)
	if code != http.StatusOK {
		t.Fatalf("resume status = %d", code)
	}
	tRow, _ = st.GetTenant(ctx, "acme")
	if tRow.Paused {
		t.Error("resume did not clear paused")
	}

	events2, err := st.ListAuditEvents(ctx, 10)
	if err != nil {
		t.Fatalf("audit list: %v", err)
	}
	acts := auditActions(events2)
	if !contains(acts, "tenant.pause") || !contains(acts, "tenant.resume") {
		t.Errorf("pause/resume audit actions = %v", acts)
	}

	// Unknown tenant pause → 404.
	code, _ = adminAPIPost(t, srv, pa, "/api/admin/tenants/ghost/pause", `{}`)
	if code != http.StatusNotFound {
		t.Errorf("ghost pause status = %d, want 404", code)
	}
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// adminAPIPatchConfig PATCHes one admin config field.
func adminAPIPatchConfig(t *testing.T, srv *httptest.Server, tok, tenantID, field, body string) (int, string) {
	t.Helper()
	return adminAPIPatch(t, srv, tok, fmt.Sprintf("/api/admin/tenants/%s/config/%s", tenantID, field), body)
}
