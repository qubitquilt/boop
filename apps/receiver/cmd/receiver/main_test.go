package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// discardLogger is the seed tests' logger (the JSON lines
// would otherwise pollute test output).
func discardLogger() *slog.Logger {
	return slog.New(slog.NewJSONHandler(io.Discard, nil))
}

func TestAcceptsJSON(t *testing.T) {
	cases := []struct {
		name   string
		accept string
		want   bool
	}{
		{"empty header", "", true},
		{"wildcard", "*/*", true},
		{"application/json", "application/json", true},
		{"application/json with charset", "application/json; charset=utf-8", true},
		{"application/* wildcard", "application/*", true},
		{"comma list with json", "text/html, application/json", true},
		{"text/html only", "text/html", false},
		{"text/plain only", "text/plain", false},
		{"xml only", "application/xml", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := acceptsJSON(c.accept); got != c.want {
				t.Errorf("acceptsJSON(%q) = %v, want %v", c.accept, got, c.want)
			}
		})
	}
}

// TestEnforceJSONAcceptMiddleware confirms the middleware
// path. The function acceptsJSON treats a missing header
// and `*/*` as permissive (curl and fetch defaults), so a
// GET without Accept passes through. A GET with `Accept:
// text/html` is rejected with 406 (the API has no HTML
// surface to render). A POST is never gated.
func TestEnforceJSONAcceptMiddleware(t *testing.T) {
	called := false
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(http.StatusOK)
	})
	wrap := enforceJSONAccept(next)

	// GET without Accept: permissive, next runs
	called = false
	rr := httptest.NewRecorder()
	wrap(rr, httptest.NewRequest(http.MethodGet, "/api/runs", nil))
	if rr.Code != http.StatusOK {
		t.Errorf("GET without Accept: code = %d, want %d (permissive default)", rr.Code, http.StatusOK)
	}
	if !called {
		t.Error("next was not called on permissive-default GET; should be")
	}

	// GET with Accept: text/html: 406, next does not run
	called = false
	rr = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/runs", nil)
	req.Header.Set("Accept", "text/html")
	wrap(rr, req)
	if rr.Code != http.StatusNotAcceptable {
		t.Errorf("GET with Accept text/html: code = %d, want %d", rr.Code, http.StatusNotAcceptable)
	}
	if called {
		t.Error("next was called on 406 path; should not be")
	}

	// GET with Accept: application/json: 200, next runs
	called = false
	rr = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/runs", nil)
	req.Header.Set("Accept", "application/json")
	wrap(rr, req)
	if rr.Code != http.StatusOK {
		t.Errorf("GET with Accept application/json: code = %d, want %d", rr.Code, http.StatusOK)
	}
	if !called {
		t.Error("next was not called on 200 path; should be")
	}

	// POST without Accept: next runs (middleware is GET-only)
	called = false
	rr = httptest.NewRecorder()
	wrap(rr, httptest.NewRequest(http.MethodPost, "/api/runs/x/telemetry", nil))
	if rr.Code != http.StatusOK {
		t.Errorf("POST without Accept: code = %d, want %d (middleware is GET-only)", rr.Code, http.StatusOK)
	}
	if !called {
		t.Error("next was not called on POST; should be")
	}
}

// TestParseInt64List covers the BOOP-251d env parser:
// whitespace tolerance, junk skipping, and the empty shape.
func TestParseInt64List(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want []int64
	}{
		{"empty", "", nil},
		{"blank", "   ", nil},
		{"single", "4242", []int64{4242}},
		{"pair", "4242,9090", []int64{4242, 9090}},
		{"spaces", " 4242 , 9090 ", []int64{4242, 9090}},
		{"junk skipped", "4242,abc,,9090", []int64{4242, 9090}},
		{"zero skipped", "0,4242", []int64{4242}},
		{"negative skipped", "-1,4242", []int64{4242}},
		{"all junk", "abc,def", nil},
	}
	for _, tc := range cases {
		got := parseInt64List(tc.in)
		if len(got) != len(tc.want) {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
			continue
		}
		for i := range got {
			if got[i] != tc.want[i] {
				t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
				break
			}
		}
	}
}

// BOOP-260b: the homelab seed writes the Power Solo rung of
// the plan ladder — plan=power_solo, boop-medium, 30 GB,
// 50 reviews/day — and stays a no-op once any tenant
// exists. This is the exit criterion's seed assertion.
func TestSeedHomelabTenant_PowerSoloLadder(t *testing.T) {
	t.Setenv("BOOP_HOMELAB_TENANT_ID", "qubitquilt")
	t.Setenv("WEBHOOK_SECRET", "test-webhook-secret")

	path := filepath.Join(t.TempDir(), "boop.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	if err := seedHomelabTenant(context.Background(), st, kms.NewNoop(), discardLogger()); err != nil {
		t.Fatalf("seed: %v", err)
	}
	tenant, err := st.GetTenant(context.Background(), "qubitquilt")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if tenant.Plan != store.PlanPowerSolo {
		t.Errorf("plan = %q, want power_solo", tenant.Plan)
	}
	if tenant.PriorityClass != "boop-medium" {
		t.Errorf("priority_class = %q, want boop-medium", tenant.PriorityClass)
	}
	if tenant.StorageQuotaGB != 30 {
		t.Errorf("storage_quota_gb = %d, want 30", tenant.StorageQuotaGB)
	}
	if tenant.DailyReviewLimit != 50 {
		t.Errorf("daily_review_limit = %d, want 50", tenant.DailyReviewLimit)
	}

	// BOOP-270c: the seed writes the tenant_config row with
	// the current persona + no-op defaults. The row reads
	// back through the same helper the tenant API (BOOP-273)
	// will use.
	cfg, err := st.GetTenantConfig(context.Background(), "qubitquilt")
	if err != nil {
		t.Fatalf("get tenant config: %v", err)
	}
	var persona struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(cfg.Persona, &persona); err != nil {
		t.Fatalf("decode seeded persona: %v", err)
	}
	if persona.Name != "Boop" {
		t.Errorf("seeded persona name = %q, want Boop", persona.Name)
	}
	if len(cfg.AllowedRepos) != 1 || cfg.AllowedRepos[0] != "*" {
		t.Errorf("seeded allowed_repos = %v, want [\"*\"]", cfg.AllowedRepos)
	}

	// Idempotence: a non-empty tenants table skips the
	// seed, so a re-boot never rewrites an operator-tuned
	// row.
	if _, err := st.UpsertTenant(context.Background(), store.Tenant{
		ID: "other", DisplayName: "other", Plan: store.PlanSolo, StorageQuotaGB: 10,
	}); err != nil {
		t.Fatalf("seed second tenant: %v", err)
	}
	if err := seedHomelabTenant(context.Background(), st, kms.NewNoop(), discardLogger()); err != nil {
		t.Fatalf("reseed: %v", err)
	}
}

// BOOP-260b: the plan env override still wins for dev
// clusters, and an unknown plan value degrades to the solo
// rung's limits (never uncapped, never high priority).
func TestSeedHomelabTenant_PlanOverride(t *testing.T) {
	t.Setenv("BOOP_HOMELAB_TENANT_ID", "devlab")
	t.Setenv("WEBHOOK_SECRET", "test-webhook-secret")
	t.Setenv("BOOP_HOMELAB_PLAN", "team")

	path := filepath.Join(t.TempDir(), "boop.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	if err := seedHomelabTenant(context.Background(), st, kms.NewNoop(), discardLogger()); err != nil {
		t.Fatalf("seed: %v", err)
	}
	tenant, err := st.GetTenant(context.Background(), "devlab")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	if tenant.Plan != store.PlanTeam {
		t.Errorf("plan = %q, want team", tenant.Plan)
	}
	if tenant.DailyReviewLimit != 200 || tenant.StorageQuotaGB != 100 {
		t.Errorf("limits = %d/day %d GB, want the team rung (200/day, 100 GB)", tenant.DailyReviewLimit, tenant.StorageQuotaGB)
	}
}

// BOOP-260b: without a webhook secret the seed fails loud —
// a tenant row without an encrypted secret would 401 every
// webhook.
func TestSeedHomelabTenant_RequiresWebhookSecret(t *testing.T) {
	t.Setenv("BOOP_HOMELAB_TENANT_ID", "qubitquilt")
	t.Setenv("WEBHOOK_SECRET", "")

	path := filepath.Join(t.TempDir(), "boop.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	if err := seedHomelabTenant(context.Background(), st, kms.NewNoop(), discardLogger()); err == nil {
		t.Fatal("seed without WEBHOOK_SECRET should fail")
	} else if !strings.Contains(err.Error(), "WEBHOOK_SECRET") {
		t.Errorf("err = %v, want a WEBHOOK_SECRET mention", err)
	}
}

// BOOP-288 D5: the /dashboard/* surface is gone. main.go is
// the only place routes register, so the guard reads the
// source and fails if a /dashboard path comes back. The
// only surviving "dashboard" mentions must be the
// BOOP_DASHBOARD_TOKEN env name (the per-Job token env the
// runner Job carries since BOOP-213) and BOOP-288 notes.
func TestNoDashboardRoutes(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatalf("read main.go: %v", err)
	}
	for i, line := range strings.Split(string(src), "\n") {
		if strings.Contains(line, "/dashboard") && !strings.Contains(line, "BOOP-288") {
			t.Errorf("main.go:%d: /dashboard route or reference came back after BOOP-288: %s", i+1, strings.TrimSpace(line))
		}
	}
}
