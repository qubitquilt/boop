package webhook

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// The former BOOP-127 kind/id download contract is deliberately removed.
// These checks need no database: tenant artifact requests must not read one.
func TestTenantArtifactsDenied(t *testing.T) {
	h := &Handler{}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/tenants/{id}/runs/{runID}/artifacts", h.TenantArtifacts)
	mux.HandleFunc("/api/tenants/{id}/runs/{runID}/artifacts/{rest...}", h.TenantArtifacts)
	for _, suffix := range []string{
		"", "/", "/summary/download", "/prompt/download", "/response/download",
		"/1/download", "/999999/download", "/not-a-kind/download", "/1/raw",
		"/presign", "/presign-get?key=private", "/download?key=private", "/index",
	} {
		for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodPost} {
			t.Run(method+suffix, func(t *testing.T) {
				req := httptest.NewRequest(method, "/api/tenants/acme/runs/run-other/artifacts"+suffix, nil)
				req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "tenant-or-admin-session"})
				rr := httptest.NewRecorder()
				mux.ServeHTTP(rr, req)
				if rr.Code != http.StatusNotFound {
					t.Fatalf("status = %d, want 404", rr.Code)
				}
				if strings.Contains(rr.Body.String(), "private") || rr.Header().Get("Location") != "" {
					t.Fatal("denial leaked storage data or redirected")
				}
			})
		}
	}
}

func TestTenantArtifactAdminGate(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	sessions, err := auth.NewSessionManager("test-tenant-artifact-session-secret")
	if err != nil {
		t.Fatal(err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions}, logger)
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{cfg: Config{JobTokenSecret: "test-runner-secret"}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/admin/runs/{id}/artifacts/{artifactId}/raw", authH.RequireSession(authH.RequirePlatformAdmin(h.AdminRunArtifactRaw)))
	mux.HandleFunc("GET /api/runs/{id}/artifacts/presign-get", h.PresignGet)
	mux.HandleFunc("GET /api/runs/{id}/prior_summary", h.PriorSummaryGet)
	for _, tc := range []struct {
		name string
		user int64
		path string
		want int
	}{
		{"anonymous raw", 0, "/api/admin/runs/r1/artifacts/1/raw", http.StatusUnauthorized},
		{"member raw", 777, "/api/admin/runs/r1/artifacts/1/raw", http.StatusForbidden},
		{"admin raw reaches handler", 9090, "/api/admin/runs/r1/artifacts/1/raw", http.StatusServiceUnavailable},
		{"member cannot presign via runner alias", 777, "/api/runs/r1/artifacts/presign-get?key=private", http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			if tc.user != 0 {
				token, err := sessions.Mint("acme", tc.user, store.RoleAdmin)
				if err != nil {
					t.Fatal(err)
				}
				req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: token})
			}
			rr := httptest.NewRecorder()
			mux.ServeHTTP(rr, req)
			if rr.Code != tc.want {
				t.Fatalf("status = %d, want %d; body=%s", rr.Code, tc.want, rr.Body.String())
			}
		})
	}
}
