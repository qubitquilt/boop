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

// streamWarn is one decoded WARN line from the handler's buffer
// logger. Decoding the JSON beats substring matching: the level, the
// message, the tenant, and the error each get their own field, so a
// no-Warn arm asserts "no WARN line" instead of a strings.Contains
// against an empty needle.
type streamWarn struct {
	Level  string `json:"level"`
	Msg    string `json:"msg"`
	Tenant string `json:"tenant"`
	Err    string `json:"err"`
}

// decodeStreamWarns returns the WARN records in a JSON log buffer.
func decodeStreamWarns(t *testing.T, logs string) []streamWarn {
	t.Helper()
	var warns []streamWarn
	for _, line := range strings.Split(strings.TrimSpace(logs), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var rec streamWarn
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("decode log line %q: %v", line, err)
		}
		if rec.Level == "WARN" {
			warns = append(warns, rec)
		}
	}
	return warns
}

// TestRunStreamDeadlineSecs_UnknownConfigWarnsAndDegrades pins the
// Warn branch in runStreamDeadlineSecs with a buffer logger
// (BOOP-455 review). It drives the HELPER, not the SSE handler — the
// handler-level fallback is covered by
// TestAdminRunLogStream_FallbackFollowsTenantDeadlineOverride — so
// the test is named for the helper it exercises.
//
// That branch is the only behavior the receiver side of the delta
// adds, so a reverted Warn would pass the suite silently. A tenant
// with no saved settings row reaches it too — GetTenantConfig
// reports the unknown-config sentinel for that steady state — and
// the Warn is what keeps a degraded stream attributable in a
// retrospective instead of indistinguishable from a tenant with no
// override. The table pins the Warn and the degrade together, and
// the unknown-config arms pin the SENTINEL the Warn carries: a store
// that reported a bare missing-row error instead would change the
// err attribute and fail the table.
func TestRunStreamDeadlineSecs_UnknownConfigWarnsAndDegrades(t *testing.T) {
	for _, tc := range []struct {
		name         string
		tenantID     string
		reviewNumber int
		seed         func(t *testing.T, st *store.Store)
		// wantDeadlineSecs is the cap in seconds, like the
		// helper's own unit.
		wantDeadlineSecs int64
		// wantWarn says whether a WARN line is expected. It is
		// its own field: the empty string used to mean "no
		// Warn" as well as "any message", and the no-Warn arms
		// then had to assert the level instead of the message.
		wantWarn bool
		// wantErr is the error the Warn's err attribute must
		// carry, wantErrNot the one it must NOT carry. Both
		// compare against the error's own text, so a renamed
		// sentinel does not break the table.
		wantErr    error
		wantErrNot error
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
			wantDeadlineSecs: 1800,
			wantWarn:         true,
			wantErr:          store.ErrUnknownTenantConfig,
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
			wantDeadlineSecs: 2700,
			wantWarn:         true,
			wantErr:          store.ErrUnknownTenantConfig,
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
			wantDeadlineSecs: 1800,
			wantWarn:         true,
			wantErrNot:       store.ErrUnknownTenantConfig,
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
			wantDeadlineSecs: 120,
			wantWarn:         false,
		},
		{
			name:             "a run with no tenant skips the lookup entirely",
			tenantID:         "",
			reviewNumber:     1,
			seed:             func(t *testing.T, st *store.Store) {},
			wantDeadlineSecs: 1800,
			wantWarn:         false,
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
			if got != tc.wantDeadlineSecs {
				t.Errorf("deadline = %ds, want the degraded %ds", got, tc.wantDeadlineSecs)
			}
			warns := decodeStreamWarns(t, logBuf.String())
			if !tc.wantWarn {
				if len(warns) != 0 {
					t.Errorf("no Warn expected, got %d: %+v", len(warns), warns)
				}
				return
			}
			if len(warns) != 1 {
				t.Fatalf("want exactly one Warn, got %d: %+v", len(warns), warns)
			}
			w := warns[0]
			if w.Msg != "admin run stream tenant deadline lookup" {
				t.Errorf("Warn message = %q, want the tenant deadline lookup warning", w.Msg)
			}
			if tc.tenantID != "" && w.Tenant != tc.tenantID {
				t.Errorf("Warn tenant = %q, want %q", w.Tenant, tc.tenantID)
			}
			if w.Err == "" {
				t.Errorf("Warn must carry the lookup error, got %+v", w)
			}
			if tc.wantErr != nil && !strings.Contains(w.Err, tc.wantErr.Error()) {
				t.Errorf("Warn err = %q, want it to carry %q", w.Err, tc.wantErr.Error())
			}
			if tc.wantErrNot != nil && strings.Contains(w.Err, tc.wantErrNot.Error()) {
				t.Errorf("Warn err = %q, must not carry %q", w.Err, tc.wantErrNot.Error())
			}
		})
	}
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
