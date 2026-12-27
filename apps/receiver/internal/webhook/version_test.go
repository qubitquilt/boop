package webhook

// GET /api/version (per-surface versioning): the receiver's own
// build stamp, unauthenticated. These tests hand-build the
// Handler the way admin_system_health_test.go does — no store,
// no session — so the no-cookie answer is what is pinned.

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func versionFixtureHandler(t *testing.T, cfg Config) *Handler {
	t.Helper()
	return &Handler{
		cfg:    cfg,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	}
}

func TestVersion_Stamped(t *testing.T) {
	h := versionFixtureHandler(t, Config{Version: "9.9.9-test", Commit: "abc123testcommit"})
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/version", h.Version)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	// No cookie: the route is registered outside any session
	// middleware, like GET /health.
	resp, err := http.Get(srv.URL + "/api/version")
	if err != nil {
		t.Fatalf("GET /api/version: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var got VersionResponse
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Version != "9.9.9-test" || got.Commit != "abc123testcommit" {
		t.Errorf("body = %+v, want the Config stamp", got)
	}
}

func TestVersion_Defaults(t *testing.T) {
	// A hand-built Handler with no stamp plumbed reports the
	// same defaults main.go's vars carry.
	h := versionFixtureHandler(t, Config{})
	resp := httptest.NewRecorder()
	h.Version(resp, httptest.NewRequest(http.MethodGet, "/api/version", nil))
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.Code)
	}
	var got VersionResponse
	if err := json.Unmarshal(resp.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Version != "dev" || got.Commit != "unknown" {
		t.Errorf("body = %+v, want dev/unknown defaults", got)
	}
}

func TestDeepHealth_CarriesVersionStamp(t *testing.T) {
	// The stamp rides the deep-health bodies additively. Pinned
	// branches: the disabled-data-layer body (store nil), the
	// store-error body (DeepCheck fails, 503), and the ok body
	// (real store). The fail and system-database flips reuse the
	// ok branch's single body construction, so pinning it covers
	// the stamp there too.
	run := func(t *testing.T, h *Handler) (int, map[string]any) {
		t.Helper()
		mux := http.NewServeMux()
		mux.HandleFunc("GET /health", h.Health)
		srv := httptest.NewServer(mux)
		t.Cleanup(srv.Close)

		resp, err := http.Get(srv.URL + "/health?deep=1")
		if err != nil {
			t.Fatalf("GET /health?deep=1: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		var got map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		return resp.StatusCode, got
	}
	assertStamp := func(t *testing.T, got map[string]any) {
		t.Helper()
		if got["version"] != "9.9.9-test" || got["commit"] != "abc123testcommit" {
			t.Errorf("version/commit = %v/%v, want the Config stamp", got["version"], got["commit"])
		}
	}
	stamped := func(t *testing.T) *Handler {
		t.Helper()
		return versionFixtureHandler(t, Config{Version: "9.9.9-test", Commit: "abc123testcommit"})
	}

	t.Run("disabled data layer", func(t *testing.T) {
		code, got := run(t, stamped(t))
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200", code)
		}
		if got["status"] != "ok" || got["data_layer"] != "disabled" {
			t.Errorf("body = %+v, want the disabled-layer ok body", got)
		}
		assertStamp(t, got)
	})

	t.Run("store error", func(t *testing.T) {
		h := stamped(t)
		// A closed store makes DeepCheck fail, taking the 503
		// error branch an operator sees during an outage.
		h.store = storetest.Open(t)
		if err := h.store.Close(); err != nil {
			t.Fatalf("close store: %v", err)
		}
		code, got := run(t, h)
		if code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503", code)
		}
		if got["status"] != "error" {
			t.Errorf("body = %+v, want the error body", got)
		}
		assertStamp(t, got)
	})

	t.Run("store ok", func(t *testing.T) {
		h := stamped(t)
		h.store = storetest.Open(t)
		code, got := run(t, h)
		if code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body = %+v", code, got)
		}
		if got["status"] != "ok" {
			t.Errorf("body = %+v, want the ok body", got)
		}
		assertStamp(t, got)
	})
}
