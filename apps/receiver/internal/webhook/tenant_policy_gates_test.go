package webhook

// BOOP-273e: the tenant-config policy gates + the pod-spec
// overrides — the wiring that makes the allowed_repos, budget,
// runner_image, and runner_resources PATCH surfaces real
// (2026-09-16 review, B1: the surface shipped end to end but
// nothing consumed the documents).

import (
	"encoding/json"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// newTenantPolicyGateFixture seeds a store-backed handler with
// an acme tenant + its default config row.
func newTenantPolicyGateFixture(t *testing.T) (*Handler, *store.Store) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "boop.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := t.Context()
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanSolo, StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenantConfig(ctx, store.DefaultTenantConfig("acme")); err != nil {
		t.Fatalf("seed config: %v", err)
	}
	h := &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobTokenSecret:  "test-job-token-secret",
		},
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:  st,
	}
	return h, st
}

func TestAllowedReposGate_WildcardAndMissingRowPass(t *testing.T) {
	h, _ := newTenantPolicyGateFixture(t)
	ctx := t.Context()
	// Default config ships allowed_repos = ["*"].
	if reason, detail := h.checkAllowedRepos(ctx, "acme", "acme", "alpha"); reason != "" || detail != "" {
		t.Errorf("wildcard allowlist refused: %q / %q", reason, detail)
	}
	// No config row at all passes too (table default is the
	// wildcard; the gate must not depend on the row existing).
	if reason, detail := h.checkAllowedRepos(ctx, "no-config-tenant", "acme", "alpha"); reason != "" {
		t.Errorf("missing config row refused: %q / %q", reason, detail)
	}
}

func TestAllowedReposGate_RefusesOutsideAllowlist(t *testing.T) {
	h, st := newTenantPolicyGateFixture(t)
	ctx := t.Context()
	cfg, err := st.GetTenantConfig(ctx, "acme")
	if err != nil {
		t.Fatalf("get config: %v", err)
	}
	cfg.AllowedRepos = []string{"acme/alpha", "acme/beta"}
	if _, err := st.UpsertTenantConfig(ctx, cfg); err != nil {
		t.Fatalf("upsert config: %v", err)
	}
	if reason, _ := h.checkAllowedRepos(ctx, "acme", "acme", "alpha"); reason != "" {
		t.Errorf("allowlisted repo refused: %q", reason)
	}
	reason, detail := h.checkAllowedRepos(ctx, "acme", "acme", "other")
	if reason != "repo_not_allowed" {
		t.Errorf("reason = %q, want repo_not_allowed", reason)
	}
	if !strings.Contains(detail, "acme/other") {
		t.Errorf("detail = %q, want the refused repo in it", detail)
	}
	// A partial name must not slip through: "acme/alph" is not
	// an allowlist entry.
	if reason, _ := h.checkAllowedRepos(ctx, "acme", "acme", "alph"); reason != "repo_not_allowed" {
		t.Errorf("prefix repo reason = %q, want refusal", reason)
	}
}

func TestMonthlyBudgetGate_NoCapOrUnderCapPasses(t *testing.T) {
	h, st := newTenantPolicyGateFixture(t)
	ctx := t.Context()
	// Default budget doc {} → no cap.
	if reason, _ := h.checkMonthlyBudget(ctx, "acme"); reason != "" {
		t.Errorf("empty budget doc refused: %q", reason)
	}
	cfg, _ := st.GetTenantConfig(ctx, "acme")
	if _, err := st.UpsertTenantConfig(ctx, func() store.TenantConfig {
		c := cfg
		c.Budget = json.RawMessage(`{"monthly_usd_cap": 10}`)
		return c
	}()); err != nil {
		t.Fatalf("upsert config: %v", err)
	}
	if reason, _ := h.checkMonthlyBudget(ctx, "acme"); reason != "" {
		t.Errorf("under-cap spend refused: %q", reason)
	}
}

func TestMonthlyBudgetGate_PausedAtCapAndResetAt(t *testing.T) {
	h, st := newTenantPolicyGateFixture(t)
	ctx := t.Context()
	cfg, err := st.GetTenantConfig(ctx, "acme")
	if err != nil {
		t.Fatalf("get config: %v", err)
	}
	c := cfg
	c.Budget = json.RawMessage(`{"monthly_usd_cap": 5, "on_cap_behavior": "pause"}`)
	if _, err := st.UpsertTenantConfig(ctx, c); err != nil {
		t.Fatalf("upsert config: %v", err)
	}
	// Seed spend: a run this month with $7 of telemetry.
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "run-b1", Owner: "acme", Repo: "alpha", PRNumber: 1,
		TenantID: "acme", Status: store.StatusSucceeded,
		StartedAt: now.Add(-time.Hour), UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if err := st.RecordTelemetry(ctx, store.Telemetry{
		RunID: "run-b1", Model: "m", InputTokens: 1, OutputTokens: 1,
		TotalTokens: 2, CostUSD: 7.5, RecordedAt: now,
	}); err != nil {
		t.Fatalf("seed telemetry: %v", err)
	}
	reason, resetAt := h.checkMonthlyBudget(ctx, "acme")
	if reason != "monthly_budget" {
		t.Errorf("reason = %q, want monthly_budget", reason)
	}
	if resetAt.IsZero() || !resetAt.After(now) {
		t.Errorf("resetAt = %v, want a future period boundary", resetAt)
	}
}

func TestMonthlyBudgetGate_ContinueBehaviorProceeds(t *testing.T) {
	h, st := newTenantPolicyGateFixture(t)
	ctx := t.Context()
	cfg, _ := st.GetTenantConfig(ctx, "acme")
	c := cfg
	c.Budget = json.RawMessage(`{"monthly_usd_cap": 5, "on_cap_behavior": "continue"}`)
	if _, err := st.UpsertTenantConfig(ctx, c); err != nil {
		t.Fatalf("upsert config: %v", err)
	}
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "run-b2", Owner: "acme", Repo: "boop", PRNumber: 2,
		TenantID: "acme", Status: store.StatusSucceeded,
		StartedAt: now.Add(-time.Hour), UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
	if err := st.RecordTelemetry(ctx, store.Telemetry{
		RunID: "run-b2", Model: "m", InputTokens: 1, OutputTokens: 1,
		TotalTokens: 2, CostUSD: 99, RecordedAt: now,
	}); err != nil {
		t.Fatalf("seed telemetry: %v", err)
	}
	if reason, _ := h.checkMonthlyBudget(ctx, "acme"); reason != "" {
		t.Errorf("on_cap_behavior=continue refused: %q", reason)
	}
}

// --- pod-spec overrides (jobbuilder.go) ----------------------------------

func TestTenantRunnerImage_ParsesDoc(t *testing.T) {
	const def = "ghcr.io/qubitquilt/boop-runner:dev"
	cases := []struct {
		name string
		doc  string
		want string
	}{
		{name: "empty keeps default", doc: "", want: def},
		{name: "table default keeps default", doc: "{}", want: def},
		{name: "repository+tag overrides", doc: `{"repository":"ghcr.io/acme/runner","tag":"v2"}`, want: "ghcr.io/acme/runner:v2"},
		{name: "digest appended", doc: `{"repository":"ghcr.io/acme/runner","tag":"v2","digest":"sha256:abc"}`, want: "ghcr.io/acme/runner:v2@sha256:abc"},
		{name: "bare hex digest normalized", doc: `{"repository":"ghcr.io/acme/runner","tag":"v2","digest":"abc"}`, want: "ghcr.io/acme/runner:v2@sha256:abc"},
		{name: "missing repository falls back", doc: `{"tag":"v2"}`, want: def},
		{name: "missing tag falls back", doc: `{"repository":"ghcr.io/acme/runner"}`, want: def},
		{name: "corrupt doc falls back", doc: `{not json`, want: def},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tenantRunnerImage(def, tc.doc); got != tc.want {
				t.Errorf("tenantRunnerImage(%q) = %q, want %q", tc.doc, got, tc.want)
			}
		})
	}
}

func TestTenantRunnerResources_ParsesDoc(t *testing.T) {
	req, lim, dl := tenantRunnerResources("")
	if req != nil || lim != nil || dl != 0 {
		t.Errorf("empty doc = %v/%v/%d, want all-zero", req, lim, dl)
	}
	req, lim, dl = tenantRunnerResources(`{}`)
	if req != nil || lim != nil || dl != 0 {
		t.Errorf("table default = %v/%v/%d, want nil/nil/0", req, lim, dl)
	}
	req, lim, dl = tenantRunnerResources(`{"cpu_request":"2","memory_limit":"8Gi","active_deadline_seconds":1200}`)
	cpuQ := req[corev1.ResourceCPU]
	if cpuQ.String() != "2" {
		t.Errorf("cpu request = %s, want 2", cpuQ.String())
	}
	memQ := lim[corev1.ResourceMemory]
	if memQ.String() != "8Gi" {
		t.Errorf("memory limit = %s, want 8Gi", memQ.String())
	}
	if dl != 1200 {
		t.Errorf("deadline = %d, want 1200", dl)
	}
	// Bad quantities are dropped, not fatal.
	req, _, _ = tenantRunnerResources(`{"cpu_request":"not-a-quantity"}`)
	if _, ok := req["cpu"]; ok {
		t.Errorf("bad quantity accepted: %v", req)
	}
}

func TestMergeResourceList_OverridesPerKey(t *testing.T) {
	base := corev1.ResourceList{}
	base[corev1.ResourceCPU] = resource.MustParse("1")
	over := corev1.ResourceList{}
	over[corev1.ResourceMemory] = resource.MustParse("9Gi")
	merged := mergeResourceList(base, over)
	mergedCPU := merged[corev1.ResourceCPU]
	if mergedCPU.String() != "1" {
		t.Errorf("cpu = %s, want the default 1", mergedCPU.String())
	}
	mergedMem := merged[corev1.ResourceMemory]
	if mergedMem.String() != "9Gi" {
		t.Errorf("memory = %s, want the override 9Gi", mergedMem.String())
	}
}
