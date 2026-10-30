package webhook

// BOOP-138: the SSE live-stream handler. The gate composition
// mirrors main.go; the relay uses the same injectable
// kubernetes.Interface seam the reconciler tests use (fake
// clientset for structure, a real clientset against a slow
// local server to pin the write-timeout exemption).

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newRunStreamFixture(t *testing.T, kube kubernetes.Interface, streamMax time.Duration) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme Corp", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-live-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1,
		CommitSHA: "aaaaaaa", Status: store.StatusRunning, StartedAt: time.Now().UTC(), TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed running run: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-done-bbbbbbb", Owner: "acme", Repo: "boop", PRNumber: 2,
		CommitSHA: "bbbbbbb", Status: store.StatusSucceeded, StartedAt: time.Now().UTC(), TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed done run: %v", err)
	}
	wh := &Handler{
		cfg: Config{
			JobTokenSecret:  "test-job-token-secret",
			TargetNamespace: "dev-tools",
			RunLogStreamMax: streamMax,
		},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kube:   kube,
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
	// Registered WITHOUT enforceJSONAccept, exactly as main.go
	// does — the response is text/event-stream.
	mux.HandleFunc("GET /api/admin/runs/{id}/logs/stream",
		authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunLogStream)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

// readSSE fetches the stream and returns the raw body (bounded
// so a misbehaving handler cannot hang the test).
func readSSE(t *testing.T, url string, cookie string, timeout time.Duration) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if cookie != "" {
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: cookie})
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		return 0, ""
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(raw)
}

func TestAdminRunLogStream_GateAndTerminalRefusal(t *testing.T) {
	srv, _ := newRunStreamFixture(t, fake.NewSimpleClientset(), 2*time.Second)
	pa := adminRunsFixtureToken(t)

	code, _ := readSSE(t, srv.URL+"/api/admin/runs/boop-acme-live-aaaaaaa/logs/stream", "", 5*time.Second)
	if code != http.StatusUnauthorized {
		t.Errorf("anonymous status = %d, want 401", code)
	}
	code, _ = readSSE(t, srv.URL+"/api/admin/runs/boop-acme-live-aaaaaaa/logs/stream", memberRunsFixtureToken(t), 5*time.Second)
	if code != http.StatusForbidden {
		t.Errorf("member status = %d, want 403", code)
	}
	// A terminal run is 409 — the artifact path is the read
	// route for terminal runs.
	code, body := readSSE(t, srv.URL+"/api/admin/runs/boop-acme-done-bbbbbbb/logs/stream", pa, 5*time.Second)
	if code != http.StatusConflict {
		t.Fatalf("terminal run status = %d, want 409; body=%s", code, body)
	}
	var conflict struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal([]byte(body), &conflict); err != nil || conflict.Reason != "run_already_terminal" {
		t.Errorf("conflict body = %s, want reason run_already_terminal", body)
	}
	// Unknown run → 404.
	code, _ = readSSE(t, srv.URL+"/api/admin/runs/boop-acme-nope-zzzzzzz/logs/stream", pa, 5*time.Second)
	if code != http.StatusNotFound {
		t.Errorf("unknown run status = %d, want 404", code)
	}
}

func TestAdminRunLogStream_RelayAndEndEvent(t *testing.T) {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "boop-acme-live-aaaaaaa-pod", Namespace: "dev-tools",
			Labels: map[string]string{"job-name": "boop-acme-live-aaaaaaa"},
		},
		Status: corev1.PodStatus{StartTime: &metav1.Time{Time: time.Now().UTC().Add(-time.Minute)}},
	}
	srv, _ := newRunStreamFixture(t, fake.NewSimpleClientset(pod), 5*time.Second)
	pa := adminRunsFixtureToken(t)

	// The fake clientset serves a fixed log body ("fake logs");
	// the handler must relay it as a data event and follow the
	// EOF with an end event carrying the fresh store status.
	code, body := readSSE(t, srv.URL+"/api/admin/runs/boop-acme-live-aaaaaaa/logs/stream", pa, 15*time.Second)
	if code != http.StatusOK {
		t.Fatalf("stream status = %d, want 200; body=%s", code, body)
	}
	if !strings.Contains(body, "data: fake logs\n") {
		t.Errorf("log line not relayed as a data event: %q", body)
	}
	if !strings.Contains(body, "event: end\n") {
		t.Errorf("EOF must emit a final end event: %q", body)
	}
	if !strings.Contains(body, `"status":"running"`) {
		t.Errorf("end event must carry the fresh store status: %q", body)
	}
}

func TestAdminRunLogStream_WaitingForPod(t *testing.T) {
	// No pods seeded: the stream announces waiting and keeps
	// probing until the deadline closes it with an end event.
	srv, _ := newRunStreamFixture(t, fake.NewSimpleClientset(), 1500*time.Millisecond)
	pa := adminRunsFixtureToken(t)
	code, body := readSSE(t, srv.URL+"/api/admin/runs/boop-acme-live-aaaaaaa/logs/stream", pa, 15*time.Second)
	if code != http.StatusOK {
		t.Fatalf("stream status = %d, want 200", code)
	}
	if !strings.Contains(body, "event: waiting\n") {
		t.Errorf("no-pod stream must emit waiting events: %q", body)
	}
	if !strings.Contains(body, "event: end\n") {
		t.Errorf("the deadline must close the stream with an end event: %q", body)
	}
}

// TestAdminRunLogStream_FallbackFollowsTenantDeadlineOverride
// pins the fallback branch: RunLogStreamMax unset, so the cap
// comes from resolveJobDeadlineSecs — and the tenant's
// active_deadline_seconds override must reach it, not the
// review-kind default. The override is shortened to 2s, so a
// correct handler closes the stream at ~2s with an end event;
// the pre-BOOP-455 fallback hardcoded the tenant deadline to 0,
// leaving the cap at the 30-min review-kind default, which the
// bounded read would hit as a truncated body with no end event.
func TestAdminRunLogStream_FallbackFollowsTenantDeadlineOverride(t *testing.T) {
	srv, st := newRunStreamFixture(t, fake.NewSimpleClientset(), 0)
	pa := adminRunsFixtureToken(t)
	cfg := store.DefaultTenantConfig("acme")
	cfg.RunnerResources = json.RawMessage(`{"active_deadline_seconds": 2}`)
	if _, err := st.UpsertTenantConfig(context.Background(), cfg); err != nil {
		t.Fatalf("seed tenant config: %v", err)
	}
	code, body := readSSE(t, srv.URL+"/api/admin/runs/boop-acme-live-aaaaaaa/logs/stream", pa, 15*time.Second)
	if code != http.StatusOK {
		t.Fatalf("stream status = %d, want 200; body=%s", code, body)
	}
	if !strings.Contains(body, "event: waiting\n") {
		t.Errorf("no-pod stream must emit waiting events: %q", body)
	}
	if !strings.Contains(body, "event: end\n") {
		t.Errorf("the tenant override must bound the stream with an end event: %q", body)
	}
}

// TestAdminRunLogStream_FallbackUnknownConfigWarnsAndDegrades pins
// the Warn branch in runStreamDeadlineSecs with a buffer logger
// (BOOP-455 review). That branch is the only behavior the receiver
// side of the delta adds, so a reverted Warn would pass the suite
// silently. A tenant with no saved settings row reaches it too —
// GetTenantConfig reports the unknown-config sentinel for that
// steady state — and the Warn is what keeps a degraded stream
// attributable in a retrospective instead of indistinguishable
// from a tenant with no override. The table pins the Warn and the
// degrade together.
func TestAdminRunLogStream_FallbackUnknownConfigWarnsAndDegrades(t *testing.T) {
	for _, tc := range []struct {
		name         string
		tenantID     string
		reviewNumber int
		seed         func(t *testing.T, st *store.Store)
		wantDeadline time.Duration
		wantWarn     string // substring the Warn must carry; "" = no Warn
	}{
		{
			name:         "unknown-config (no saved settings row) warns and degrades to the 30-min default",
			tenantID:     "acme",
			reviewNumber: 1,
			seed: func(t *testing.T, st *store.Store) {
				// The tenant exists but has never saved settings —
				// the unknown-config steady state, not a failure.
				if _, err := st.UpsertTenant(context.Background(), store.Tenant{ID: "acme", DisplayName: "Acme Corp", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
					t.Fatalf("seed tenant: %v", err)
				}
			},
			wantDeadline: 1800 * time.Second,
			wantWarn:     "admin run stream tenant deadline lookup",
		},
		{
			name:         "a re-review degrades to the 45-min default",
			tenantID:     "acme",
			reviewNumber: 2,
			seed: func(t *testing.T, st *store.Store) {
				if _, err := st.UpsertTenant(context.Background(), store.Tenant{ID: "acme", DisplayName: "Acme Corp", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
					t.Fatalf("seed tenant: %v", err)
				}
			},
			wantDeadline: 2700 * time.Second,
			wantWarn:     "admin run stream tenant deadline lookup",
		},
		{
			name:         "a generic store failure warns and degrades too",
			tenantID:     "acme",
			reviewNumber: 1,
			seed: func(t *testing.T, st *store.Store) {
				// A closed pool turns the next lookup into a
				// generic store failure — the Warn branch's
				// other arm, and the case the unknown-config
				// sentinel must not mask.
				if err := st.Close(); err != nil {
					t.Fatalf("close store: %v", err)
				}
			},
			wantDeadline: 1800 * time.Second,
			wantWarn:     "admin run stream tenant deadline lookup",
		},
		{
			name:         "a tenant override does not warn",
			tenantID:     "acme",
			reviewNumber: 1,
			seed: func(t *testing.T, st *store.Store) {
				// tenant_config has an FK on the tenant row, so the
				// override needs its tenant to exist first.
				if _, err := st.UpsertTenant(context.Background(), store.Tenant{ID: "acme", DisplayName: "Acme Corp", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
					t.Fatalf("seed tenant: %v", err)
				}
				cfg := store.DefaultTenantConfig("acme")
				cfg.RunnerResources = json.RawMessage(`{"active_deadline_seconds": 120}`)
				if _, err := st.UpsertTenantConfig(context.Background(), cfg); err != nil {
					t.Fatalf("seed tenant config: %v", err)
				}
			},
			wantDeadline: 120 * time.Second,
			wantWarn:     "",
		},
		{
			name:         "a run with no tenant skips the lookup entirely",
			tenantID:     "",
			reviewNumber: 1,
			seed:         func(t *testing.T, st *store.Store) {},
			wantDeadline: 1800 * time.Second,
			wantWarn:     "",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := storetest.Open(t)
			t.Cleanup(func() { _ = st.Close() })
			tc.seed(t, st)
			var logBuf bytes.Buffer
			h := &Handler{
				cfg:    Config{JobTokenSecret: "test-job-token-secret", TargetNamespace: "dev-tools", RunLogStreamMax: 0},
				store:  st,
				logger: slog.New(slog.NewJSONHandler(&logBuf, nil)),
			}
			got := h.runStreamDeadlineSecs(context.Background(), store.Run{
				ID: "boop-acme-live-aaaaaaa", TenantID: tc.tenantID, ReviewNumber: tc.reviewNumber,
			})
			if got != tc.wantDeadline {
				t.Errorf("deadline = %v, want the degraded %v", got, tc.wantDeadline)
			}
			logs := logBuf.String()
			// strings.Contains(haystack, "") is always true, so the
			// no-warn cases must be asserted against the level, not
			// the message.
			if tc.wantWarn != "" {
				if !strings.Contains(logs, tc.wantWarn) {
					t.Errorf("Warn %q missing, logs = %s", tc.wantWarn, logs)
				}
			} else if strings.Contains(logs, `"level":"WARN"`) {
				t.Errorf("no Warn expected, logs = %s", logs)
			}
			if tc.tenantID != "" && tc.wantWarn != "" {
				if !strings.Contains(logs, `"tenant":"`+tc.tenantID+`"`) {
					t.Errorf("Warn must carry the tenant id, logs = %s", logs)
				}
				if !strings.Contains(logs, `"err":`) {
					t.Errorf("Warn must carry the lookup error, logs = %s", logs)
				}
			}
		})
	}
	// The unknown-config case's log line pins the sentinel itself:
	// a store that reports a bare missing row for the steady state
	// would change the Warn text and the check above must catch it.
}

// TestAdminRunLogStream_SurvivesWriteTimeout pins the
// write-timeout exemption. A real clientset streams from a
// slow local log source (one line every 500 ms for 4 s) while
// the receiver-side server carries a 2 s WriteTimeout — the
// production scale problem at 1/15th scale. Without the
// ResponseController exemption the server's write deadline
// kills the connection around line 4; with it every line
// arrives.
func TestAdminRunLogStream_SurvivesWriteTimeout(t *testing.T) {
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{ID: "acme", DisplayName: "Acme Corp", Plan: store.PlanPowerSolo, StorageQuotaGB: 10}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: "boop-acme-live-aaaaaaa", Owner: "acme", Repo: "boop", PRNumber: 1,
		CommitSHA: "aaaaaaa", Status: store.StatusRunning, StartedAt: time.Now().UTC(), TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	// The slow log source: 8 lines, 500 ms apart (4 s total).
	// The pods LIST endpoint answers immediately with one pod;
	// the LOG subresource trickles.
	logSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/log") {
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(http.StatusOK)
			flusher := w.(http.Flusher)
			for i := 0; i < 8; i++ {
				fmt.Fprintf(w, "line %d\n", i)
				flusher.Flush()
				time.Sleep(500 * time.Millisecond)
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"kind":"PodList","apiVersion":"v1","metadata":{},"items":[{"metadata":{"name":"boop-acme-live-aaaaaaa-pod","namespace":"dev-tools","labels":{"job-name":"boop-acme-live-aaaaaaa"}},"status":{"startTime":"2026-10-10T00:00:00Z"}}]}`))
	}))
	defer logSrv.Close()
	kube, err := kubernetes.NewForConfig(&rest.Config{Host: logSrv.URL})
	if err != nil {
		t.Fatalf("clientset: %v", err)
	}

	wh := &Handler{
		cfg: Config{
			JobTokenSecret:  "test-job-token-secret",
			TargetNamespace: "dev-tools",
			RunLogStreamMax: 30 * time.Second,
		},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
		kube:   kube,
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
	mux.HandleFunc("GET /api/admin/runs/{id}/logs/stream",
		authH.RequireSession(authH.RequirePlatformAdmin(wh.AdminRunLogStream)))
	// A REAL server struct with a write timeout — httptest's
	// default has none, which is exactly the condition the
	// exemption has to defeat.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	srvConf := &http.Server{Handler: mux, WriteTimeout: 2 * time.Second}
	go func() { _ = srvConf.Serve(ln) }()
	t.Cleanup(func() { _ = srvConf.Close() })
	baseURL := "http://" + ln.Addr().String()

	pa := adminRunsFixtureToken(t)
	_, body := readSSE(t, baseURL+"/api/admin/runs/boop-acme-live-aaaaaaa/logs/stream", pa, 20*time.Second)
	for i := 0; i < 8; i++ {
		if !strings.Contains(body, fmt.Sprintf("data: line %d\n", i)) {
			t.Errorf("line %d missing — the stream died under the write timeout; body=%q", i, body)
		}
	}
}
