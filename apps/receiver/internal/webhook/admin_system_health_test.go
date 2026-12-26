package webhook

// BOOP-140: the system-health response against hand-computed
// fixtures. Twelve completed runs (four failed) give success
// rate 8/12 and exact percentile_cont values; two stuck runs
// (heartbeat past the reconciler's grace, or none) and one
// fresh running run split the Now section; the fleet row rolls
// up per tenant in one query. p50/p95 with <10 samples is
// covered by the null guardrail (TestAdminSystemHealth_*).

import (
	"context"
	"encoding/json"
	"fmt"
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

func newSystemHealthFixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme Corp", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC()
	// Twelve completed runs inside the last hour: i=1..12,
	// duration i*1000 ms, failed when i%3==0. The duration lives in
	// the run clock (ended_at - started_at), not duration_ms — the
	// receiver never stamps duration_ms on the runner path, which is
	// why the percentile reads the clock.
	for i := 1; i <= 12; i++ {
		status := store.StatusSucceeded
		if i%3 == 0 {
			status = store.StatusFailed
		}
		start := now.Add(-30 * time.Minute)
		end := start.Add(time.Duration(i*1000) * time.Millisecond)
		if _, err := st.UpsertRun(ctx, store.Run{
			ID:         fmt.Sprintf("boop-acme-done-%02d-aaaaaaaa", i),
			Owner:      "acme", Repo: "boop", PRNumber: i, CommitSHA: "aaaaaaaa",
			Status:     status, StartedAt: start, EndedAt: &end,
			TenantID:   "acme",
		}); err != nil {
			t.Fatalf("seed run %d: %v", i, err)
		}
	}
	// Two stuck: heartbeat past the reconciler's grace, and none.
	// (UpsertRun does not write last_heartbeat_at — heartbeats
	// land via TouchRunHeartbeat — so the fresh run's heartbeat
	// is stamped below and the stuck ones are left NULL/old.)
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-stuck-old-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 21,
		CommitSHA: "bbbbbbb", Status: store.StatusRunning, StartedAt: now.Add(-2 * time.Hour),
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed stuck-old: %v", err)
	}
	if err := st.TouchRunHeartbeat(ctx, "boop-acme-stuck-old-bbbbbbb"); err != nil {
		t.Fatalf("heartbeat stuck-old: %v", err)
	}
	// Backdate the heartbeat past the grace with a direct write —
	// TouchRunHeartbeat always stamps now.
	if _, err := st.DB().ExecContext(ctx, `UPDATE runs SET last_heartbeat_at = $1 WHERE id = $2`,
		now.Add(-2*time.Hour).Format(time.RFC3339Nano), "boop-acme-stuck-old-bbbbbbb"); err != nil {
		t.Fatalf("backdate heartbeat: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-stuck-none-ccccccc", Owner: "acme", Repo: "boop", PRNumber: 22,
		CommitSHA: "ccccccc", Status: store.StatusRunning, StartedAt: now.Add(-2 * time.Hour),
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed stuck-none: %v", err)
	}
	// One fresh running run (heartbeat just stamped — not stuck).
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-live-dddddd", Owner: "acme", Repo: "boop", PRNumber: 23,
		CommitSHA: "ddddddd", Status: store.StatusRunning, StartedAt: now.Add(-5 * time.Minute),
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed live: %v", err)
	}
	if err := st.TouchRunHeartbeat(ctx, "boop-acme-live-dddddd"); err != nil {
		t.Fatalf("heartbeat live: %v", err)
	}
	// One pending run (the oldest-pending fixture).
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-pend-eeeeeee", Owner: "acme", Repo: "boop", PRNumber: 24,
		CommitSHA: "eeeeeee", Status: store.StatusPending, StartedAt: now.Add(-10 * time.Minute),
		TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed pending: %v", err)
	}

	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret", Version: "9.9.9-test", Commit: "abc123testcommit"},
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
	mux.HandleFunc("GET /api/admin/system/health", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminSystemHealth)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func TestAdminSystemHealth_Sections(t *testing.T) {
	srv, _ := newSystemHealthFixture(t)
	pa := adminRunsFixtureToken(t)

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/system/health")
	if code != http.StatusOK {
		t.Fatalf("health status = %d, want 200; body=%s", code, body)
	}
	var got AdminSystemHealthResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}

	if got.Version != "9.9.9-test" || got.Commit != "abc123testcommit" {
		t.Errorf("version/commit = %q/%q, want the receiver build stamp from Config", got.Version, got.Commit)
	}

	// Now: 1 pending, 3 running (2 stuck + 1 fresh), 14 started
	// in the last hour (12 done + live + pending), 2 stuck.
	if got.Now.PendingRuns != 1 || got.Now.RunningRuns != 3 || got.Now.RunsLastHour != 14 || got.Now.StuckRuns != 2 {
		t.Errorf("now = %+v", got.Now)
	}
	if got.Now.OldestPendingAgeSeconds == nil || *got.Now.OldestPendingAgeSeconds < 590 || *got.Now.OldestPendingAgeSeconds > 610 {
		t.Errorf("oldest_pending_age = %v, want ~600", got.Now.OldestPendingAgeSeconds)
	}

	// Performance: 12 completed, 8 succeeded; percentiles over
	// 12 samples: p50 = (6000+7000)/2 = 6500, p95 = 11450.
	if got.Perf.Window30d.CompletedRuns != 12 || got.Perf.Window30d.SucceededRuns != 8 {
		t.Errorf("30d counts = %+v", got.Perf.Window30d)
	}
	if rate := got.Perf.Window30d.SuccessRate; rate < 0.6666 || rate > 0.6668 {
		t.Errorf("success_rate = %f, want 8/12", rate)
	}
	if got.Perf.Window30d.DurationP50MS == nil || *got.Perf.Window30d.DurationP50MS != 6500 {
		t.Errorf("p50 = %v, want 6500", got.Perf.Window30d.DurationP50MS)
	}
	if got.Perf.Window30d.DurationP95MS == nil || *got.Perf.Window30d.DurationP95MS != 11450 {
		t.Errorf("p95 = %v, want 11450", got.Perf.Window30d.DurationP95MS)
	}
	// The 7d window sees the same runs (all seeded inside it).
	if got.Perf.Window7d.CompletedRuns != 12 {
		t.Errorf("7d completed = %d, want 12", got.Perf.Window7d.CompletedRuns)
	}
	// Failure-class split: 4 failed runs, all unclassified
	// (empty class) in this fixture.
	if len(got.Perf.FailureClasses) != 1 || got.Perf.FailureClasses[0].FailureClass != "" || got.Perf.FailureClasses[0].Count != 4 {
		t.Errorf("failure classes = %+v", got.Perf.FailureClasses)
	}

	// Fleet: one tenant row, 16 runs in 24h, 4 failures, 2 stuck.
	if len(got.Fleet) != 1 {
		t.Fatalf("fleet rows = %d, want 1", len(got.Fleet))
	}
	f := got.Fleet[0]
	if f.TenantID != "acme" || f.Runs24h != 16 || f.Failures24h != 4 || f.Stuck != 2 {
		t.Errorf("fleet row = %+v", f)
	}

	// Stuck rows ride the response for the panel, oldest first.
	if len(got.StuckRuns) != 2 {
		t.Fatalf("stuck rows = %d, want 2", len(got.StuckRuns))
	}
	if got.StuckRuns[0].ID != "boop-acme-stuck-old-bbbbbbb" && got.StuckRuns[0].ID != "boop-acme-stuck-none-ccccccc" {
		t.Errorf("stuck rows wrong: %+v", got.StuckRuns)
	}

	// Non-admin → 403.
	code, _ = tenantAPIGet(t, srv, memberRunsFixtureToken(t), "/api/admin/system/health")
	if code != http.StatusForbidden {
		t.Errorf("member status = %d, want 403", code)
	}
}

func TestAdminSystemHealth_PercentileGuardrail(t *testing.T) {
	// Fewer than 10 completed runs: percentiles are withheld,
	// not computed from three samples. Three completed runs is
	// the ticket's own example.
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme Corp", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	now := time.Now().UTC()
	for i := 1; i <= 3; i++ {
		if _, err := st.UpsertRun(ctx, store.Run{
			ID: fmt.Sprintf("boop-acme-tiny-%d-aaaaaaaa", i), Owner: "acme", Repo: "boop",
			PRNumber: i, CommitSHA: "aaaaaaaa", Status: store.StatusSucceeded,
			StartedAt: now.Add(-time.Hour), DurationMS: int64ptr(int64(i * 1000)),
		}); err != nil {
			t.Fatalf("seed run %d: %v", i, err)
		}
	}
	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret", Version: "9.9.9-test", Commit: "abc123testcommit"},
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
	mux.HandleFunc("GET /api/admin/system/health", authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminSystemHealth)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	pa := adminRunsFixtureToken(t)

	code, body := tenantAPIGet(t, srv, pa, "/api/admin/system/health")
	if code != http.StatusOK {
		t.Fatalf("health status = %d, want 200; body=%s", code, body)
	}
	var got AdminSystemHealthResponse
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Perf.Window30d.CompletedRuns != 3 || got.Perf.Window30d.SuccessRate != 1 {
		t.Errorf("tiny window = %+v", got.Perf.Window30d)
	}
	if got.Perf.Window30d.DurationP50MS != nil || got.Perf.Window30d.DurationP95MS != nil {
		t.Errorf("percentiles must be withheld below 10 completed samples: %+v", got.Perf.Window30d)
	}
}
