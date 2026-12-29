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
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/pgtest"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
	"github.com/michaelruelas/boop-receiver/internal/workflow"
)

// TestBOOP523_TheEnabledPathReportsTheAttachedProbe is the
// composition test for the orchestrator's wiring.
//
// The pieces are covered separately: the context, the verification,
// and the health handler. What they do not cover is the wiring
// between them, and the wiring is where the bugs live. A probe
// attached before the verification reports on a database nobody
// checked, and a probe that is never attached leaves the deep health
// check saying "disabled" while the receiver believes it is
// orchestrated.
//
// The test runs the enabled path the receiver runs: the environment
// points at the receiver's own database, the context is created, the
// system tables are verified against the receiver's connection, the
// probe is attached, and the deep health report then names the
// system database as reachable.
func TestBOOP523_TheEnabledPathReportsTheAttachedProbe(t *testing.T) {
	dsn := freshDatabase(t)
	logger := discardLogger()
	h := newTestHandler(t, dsn, logger)

	t.Setenv(workflow.EnvSystemDatabaseURL, dsn)
	t.Setenv(workflow.EnvApplicationName, "boop-receiver-test")
	t.Setenv(workflow.EnvApplicationVersion, workflow.DefaultApplicationVersion)

	orchestrator, err := attachOrchestrator(context.Background(), h, webhook.RepoModeShared, logger)
	if err != nil {
		t.Fatalf("attach the orchestrator: %v", err)
	}
	t.Cleanup(func() {
		drainCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = orchestrator.Shutdown(drainCtx, 10*time.Second)
	})

	// The deep health report the receiver would serve.
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", h.Health)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	resp, err := http.Get(srv.URL + "/health?deep=1")
	if err != nil {
		t.Fatalf("call the deep health check: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want %d; body=%s", resp.StatusCode, http.StatusOK, body)
	}
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("decode the health body %s: %v", body, err)
	}
	if got := payload["system_database"]; got != "reachable" {
		t.Errorf("system_database = %v, want %q; body=%s", got, "reachable", body)
	}
}

// freshDatabase returns the DSN of an empty, migrated database of
// the test's own.
func freshDatabase(t *testing.T) string {
	t.Helper()
	return pgtest.Fresh(t, func(ctx context.Context, dsn string) error {
		s, err := store.Open(ctx, dsn)
		if err != nil {
			return err
		}
		return s.Close()
	})
}

// newTestHandler builds the receiver's handler against a database.
//
// The handler insists on a Kubernetes client, and the health check
// never calls it, so the test points KUBECONFIG at a stub file: the
// client is built, not used.
func newTestHandler(t *testing.T, dsn string, logger *slog.Logger) *webhook.Handler {
	t.Helper()
	stub := filepath.Join(t.TempDir(), "kubeconfig")
	body := "apiVersion: v1\n" +
		"kind: Config\n" +
		"clusters:\n" +
		"- cluster:\n" +
		"    server: https://127.0.0.1:1\n" +
		"  name: test\n" +
		"contexts:\n" +
		"- context:\n" +
		"    cluster: test\n" +
		"    user: test\n" +
		"  name: test\n" +
		"current-context: test\n" +
		"users:\n" +
		"- name: test\n" +
		"  user:\n" +
		"    token: test\n"
	if err := os.WriteFile(stub, []byte(body), 0o600); err != nil {
		t.Fatalf("write the stub kubeconfig: %v", err)
	}
	t.Setenv("KUBECONFIG", stub)
	sessions, err := auth.NewSessionManager("test-secret")
	if err != nil {
		t.Fatalf("build the session manager: %v", err)
	}
	h, err := webhook.NewHandler(webhook.Config{
		DBPath:      dsn,
		KMSProvider: kms.NewNoop(),
		Sessions:    sessions,
	}, nil, logger)
	if err != nil {
		t.Fatalf("build the handler: %v", err)
	}
	return h
}
