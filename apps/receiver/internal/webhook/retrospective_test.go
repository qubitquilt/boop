package webhook

// BOOP-99 loop tests.
//
// The loop's contract mirrors loops_test.go: a no-op without a store, a
// no-op when disabled, and a cancel func that is safe to call twice. The
// behavior that matters most is that the DEFAULT state is off — the feature
// must sit in production with no producer until an operator opts in.

import (
	"context"
	"testing"
	"time"

	"io"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"log/slog"

	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newBOOP344Handler(t *testing.T) *Handler {
	t.Helper()
	s := storetest.Open(t)
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: "boop-config", Namespace: "dev-tools"},
		Data:       map[string]string{"JOB_IMAGE": "img@sha256:test"},
	}
	return &Handler{
		cfg:    Config{TargetNamespace: "dev-tools", JobTokenSecret: "s"},
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		store:  s,
		kube:   fake.NewSimpleClientset(cm),
	}
}

func TestBOOP344_SamplerNoStoreReturnsNoOp(t *testing.T) {
	h := &Handler{logger: slog.New(slog.NewJSONHandler(io.Discard, nil))}
	cancel := h.StartRetrospectiveSampler(context.Background(), time.Minute, nil, 20, 0)
	if cancel == nil {
		t.Fatal("cancel must never be nil, even without a store")
	}
	cancel() // must not panic
	cancel()
}

// The default state of the feature is OFF. An unset interval must start no
// goroutine at all.
func TestBOOP344_SamplerDisabledByDefault(t *testing.T) {
	h := newBOOP344Handler(t)
	cancel := h.StartRetrospectiveSampler(context.Background(), 0, nil, 20, 0)
	if cancel == nil {
		t.Fatal("cancel must never be nil")
	}
	defer cancel()
	// Nothing to assert beyond "it returned promptly and did not panic" —
	// a started goroutine here would dispatch retrospectives in a test that
	// never asked for one. The interval floor means a misconfigured negative
	// is also a no-op rather than a busy-loop.
	neg := h.StartRetrospectiveSampler(context.Background(), -time.Second, nil, 20, 0)
	neg()
}

// Safe to call twice, and safe with no store.
func TestBOOP344_SamplerCancelIsIdempotent(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx, cancelCtx := context.WithCancel(context.Background())
	defer cancelCtx()
	cancel := h.StartRetrospectiveSampler(ctx, time.Minute, nil, 20, 0)
	cancel()
	cancel()
}

func seedBOOP344Run(t *testing.T, h *Handler, id string, status string) {
	t.Helper()
	ctx := context.Background()
	if _, err := h.store.UpsertTenant(ctx, store.Tenant{
		ID: "tenant-1", DisplayName: "t", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 1,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC()
	// BOOP-121: the runs FK demands a prs row per seeded run.
	if err := h.store.EnsurePR(ctx, "tenant-1", "qubitquilt", "boop", 1); err != nil {
		t.Fatalf("ensure pr: %v", err)
	}
	if _, err := h.store.DB().ExecContext(ctx, `
		INSERT INTO runs (id, owner, repo, pr_number, commit_sha, status, tenant_id,
			started_at, ended_at, duration_ms, created_at, updated_at)
		VALUES ($1,'qubitquilt','boop',1,$1,$2,'tenant-1',$3,$3,1000,$3,$3)
	`, id, status, now.Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed run %s: %v", id, err)
	}
}

// A tick selects candidates, creates their rows, and calls the builder.
func TestBOOP344_TickCreatesRowsAndDispatches(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP344Run(t, h, "run-2", "succeeded")

	var built []string
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		BuildJob: func(c store.RetroCandidate, seed string) error {
			built = append(built, c.RunID)
			return nil
		},
		RunID: func(runID string) string { return "retro-" + runID },
	})
	if err != nil {
		t.Fatalf("sampleRetrospectivesOnceDeps: %v", err)
	}
	if n != 2 {
		t.Errorf("dispatched %d, want 2", n)
	}
	if len(built) != 2 {
		t.Errorf("builder called %d times, want 2", len(built))
	}
	rows, err := h.store.ListRetrospectives(ctx, store.ListRetrospectivesFilter{})
	if err != nil {
		t.Fatalf("ListRetrospectives: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("want 2 retrospective rows, got %d", len(rows))
	}
	for _, r := range rows {
		if r.Stratum != store.RetroStratumBaseline {
			t.Errorf("stratum = %q, want baseline", r.Stratum)
		}
		if r.WindowSeed == "" {
			t.Error("window_seed must be recorded so the set is reproducible")
		}
	}
}

// A second tick must not re-sample the same runs.
func TestBOOP344_SecondTickSkipsAlreadySampled(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP344Run(t, h, "run-2", "succeeded")
	deps := RetroSamplerDeps{RunID: func(r string) string { return "retro-" + r }}
	if _, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, deps); err != nil {
		t.Fatalf("first tick: %v", err)
	}
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, deps)
	if err != nil {
		t.Fatalf("second tick: %v", err)
	}
	if n != 0 {
		t.Errorf("second tick dispatched %d, want 0", n)
	}
}

// One bad candidate must not abort the batch: the failure is recorded on
// that row and the rest still dispatch.
func TestBOOP344_OneFailingCandidateDoesNotAbortTheBatch(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP344Run(t, h, "run-2", "succeeded")
	seedBOOP344Run(t, h, "run-3", "succeeded")

	var attempted []string
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		BuildJob: func(c store.RetroCandidate, seed string) error {
			attempted = append(attempted, c.RunID)
			if c.RunID == "run-2" {
				return context.DeadlineExceeded
			}
			return nil
		},
		RunID: func(r string) string { return "retro-" + r },
	})
	if err != nil {
		t.Fatalf("tick should not return an error for one bad candidate: %v", err)
	}
	if len(attempted) != 3 {
		t.Errorf("builder attempted %d candidates, want all 3", len(attempted))
	}
	if n != 2 {
		t.Errorf("dispatched %d, want 2 (one failed)", n)
	}
	failed, err := h.store.GetRetrospective(ctx, "retro-run-2")
	if err != nil {
		t.Fatalf("GetRetrospective: %v", err)
	}
	if failed.Status != store.RetroStatusFailed {
		t.Errorf("status = %q, want failed", failed.Status)
	}
	if failed.Error == nil {
		t.Error("the failure reason must be recorded on the row")
	}
	// BOOP-442: the attempt is spent at insert time and the failure schedules
	// the next one, so the row is retryable rather than final.
	if failed.SubmitAttempts != 1 {
		t.Errorf("submit_attempts = %d, want 1", failed.SubmitAttempts)
	}
	if failed.RetryAfter == nil {
		t.Error("a submission failure must schedule a retry while the budget remains")
	}
}

// BOOP-105's backstop: the budget check runs BEFORE selection, so an
// exhausted ceiling dispatches nothing at all.
func TestBOOP344_BudgetExhaustedDispatchesNothing(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	if _, _, err := h.store.CreateRetrospective(ctx, store.Retrospective{
		ID: "retro-old", RunID: "run-1", TenantID: "tenant-1",
		Stratum: store.RetroStratumBaseline, WindowSeed: "old", Status: store.RetroStatusSucceeded,
		ReviewedOwner: "q", ReviewedRepo: "b", ReviewedPR: 1, ReviewedSHA: "x",
	}); err != nil {
		t.Fatalf("seed retro: %v", err)
	}
	// Burn budget on a DIFFERENT run so the eligible pool is non-empty.
	seedBOOP344Run(t, h, "run-2", "succeeded")
	if _, err := h.store.FinishRetrospective(ctx, "retro-old", store.RetroStatusSucceeded,
		store.RetroCounters{CostUSD: 10}); err != nil {
		t.Fatalf("finish: %v", err)
	}

	builderCalled := false
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		MonthlyBudgetUSD: 5,
		BuildJob: func(c store.RetroCandidate, seed string) error {
			builderCalled = true
			return nil
		},
		RunID: func(r string) string { return "retro-" + r },
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if n != 0 || builderCalled {
		t.Errorf("over budget must dispatch nothing (n=%d, builder_called=%v)", n, builderCalled)
	}
}

// A budget with headroom does not block.
func TestBOOP344_BudgetWithHeadroomDispatches(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		MonthlyBudgetUSD: 100,
		RunID:            func(r string) string { return "retro-" + r },
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if n != 1 {
		t.Errorf("dispatched %d, want 1", n)
	}
}

// The repo allowlist is the gate, and it is enforced end to end.
func TestBOOP344_TickHonoursRepoAllowlist(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-boop", "succeeded")
	// BOOP-121: the runs FK demands a prs row per seeded run.
	if err := h.store.EnsurePR(ctx, "tenant-1", "acme", "widgets", 1); err != nil {
		t.Fatalf("ensure pr: %v", err)
	}
	if _, err := h.store.DB().ExecContext(ctx, `
		INSERT INTO runs (id, owner, repo, pr_number, commit_sha, status, tenant_id,
			started_at, ended_at, duration_ms, created_at, updated_at)
		VALUES ('run-other','acme','widgets',1,'x','succeeded','tenant-1',$1,$1,1000,$1,$1)
	`, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed other repo: %v", err)
	}
	n, err := h.sampleRetrospectivesOnceDeps(ctx, []string{"qubitquilt/boop"}, 20, RetroSamplerDeps{
		RunID: func(r string) string { return "retro-" + r },
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if n != 1 {
		t.Fatalf("dispatched %d, want 1 (only the allowlisted repo)", n)
	}
	rows, _ := h.store.ListRetrospectives(ctx, store.ListRetrospectivesFilter{})
	if len(rows) != 1 || rows[0].ReviewedRepo != "boop" {
		t.Errorf("wrong repo sampled: %+v", rows)
	}
}

// One audit row per TICK, not per candidate — a tick is the unit an operator
// reviews, and per-candidate rows would be 20 rows per half hour.
func TestBOOP344_OneAuditRowPerTick(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	seedBOOP344Run(t, h, "run-2", "succeeded")

	if _, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		RunID: func(r string) string { return "retro-" + r },
	}); err != nil {
		t.Fatalf("tick: %v", err)
	}
	var count int
	if err := h.store.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM audit_events WHERE action = 'tenant.retrospective_dispatch'`,
	).Scan(&count); err != nil {
		t.Fatalf("count audit: %v", err)
	}
	if count != 1 {
		t.Errorf("audit rows = %d, want exactly 1 per tick", count)
	}

	// A tick with no candidates writes no audit row.
	if _, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		RunID: func(r string) string { return "retro-" + r },
	}); err != nil {
		t.Fatalf("second tick: %v", err)
	}
	if err := h.store.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM audit_events WHERE action = 'tenant.retrospective_dispatch'`,
	).Scan(&count); err != nil {
		t.Fatalf("count audit: %v", err)
	}
	if count != 1 {
		t.Errorf("a no-candidate tick wrote an audit row (total %d)", count)
	}
}

// The audit row must sit in the EXISTING tenant bucket, so the admin audit
// filter does not need a new value (and its hand-duplicated error string
// does not need a second edit).
func TestBOOP344_AuditActionUsesExistingTenantBucket(t *testing.T) {
	if !store.ValidAuditTargetType("tenant") {
		t.Fatal("the tenant target type must remain valid")
	}
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	if _, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		RunID: func(r string) string { return "retro-" + r },
	}); err != nil {
		t.Fatalf("tick: %v", err)
	}
	var action, actor string
	if err := h.store.DB().QueryRowContext(ctx,
		`SELECT action, actor FROM audit_events WHERE action = 'tenant.retrospective_dispatch'`,
	).Scan(&action, &actor); err != nil {
		t.Fatalf("read audit: %v", err)
	}
	if actor != "system:receiver" {
		t.Errorf("actor = %q, want system:receiver", actor)
	}
}

// A nil builder is selection-only mode: rows are created, no Job submitted.
func TestBOOP344_NilBuilderIsSelectionOnly(t *testing.T) {
	h := newBOOP344Handler(t)
	ctx := context.Background()
	seedBOOP344Run(t, h, "run-1", "succeeded")
	n, err := h.sampleRetrospectivesOnceDeps(ctx, nil, 20, RetroSamplerDeps{
		RunID: func(r string) string { return "retro-" + r },
	})
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if n != 1 {
		t.Errorf("counted %d, want 1", n)
	}
}
