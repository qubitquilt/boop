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
	// Store nil takes the disabled-data-layer branch; the stamp
	// rides every deep-health branch additively.
	h := versionFixtureHandler(t, Config{Version: "9.9.9-test", Commit: "abc123testcommit"})
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", h.Health)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	resp, err := http.Get(srv.URL + "/health?deep=1")
	if err != nil {
		t.Fatalf("GET /health?deep=1: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var got map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got["status"] != "ok" || got["data_layer"] != "disabled" {
		t.Errorf("body = %+v, want the disabled-layer ok body", got)
	}
	if got["version"] != "9.9.9-test" || got["commit"] != "abc123testcommit" {
		t.Errorf("version/commit = %v/%v, want the Config stamp", got["version"], got["commit"])
	}
}
