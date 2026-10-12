package webhook

// BOOP-378: the download keyed on the artifact id. Two artifacts
// of the same kind must resolve different keys; a cross-tenant
// artifact id reads as 404, never 403; the kind route keeps
// working for the summary tab.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/artifacts"
	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newBOOP378Fixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	ctx := context.Background()
	for _, tc := range []struct{ id, name string }{
		{"acme", "Acme Corp"}, {"other", "Other Inc"},
	} {
		if _, err := st.UpsertTenant(ctx, store.Tenant{
			ID: tc.id, DisplayName: tc.name, Plan: store.PlanSolo, StorageQuotaGB: 5,
		}); err != nil {
			t.Fatalf("seed tenant %s: %v", tc.id, err)
		}
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed membership: %v", err)
	}
	for _, runID := range []string{"run-acme", "run-other"} {
		now := time.Now().UTC()
		tenant := "acme"
		if runID == "run-other" {
			tenant = "other"
		}
		if _, err := st.UpsertRun(ctx, store.Run{
			ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
			CommitSHA: "abc1234", Status: store.StatusSucceeded,
			StartedAt: now, CreatedAt: now, UpdatedAt: now, TenantID: tenant,
		}); err != nil {
			t.Fatalf("seed run %s: %v", runID, err)
		}
	}
	// Two response artifacts on the same run — the bug the ticket
	// exists to fix — plus one artifact on the other tenant's run.
	for _, a := range []store.Artifact{
		{RunID: "run-acme", Kind: "response", S3Key: "acme/acme-boop/run-acme/response/1-response.json", Uploaded: true},
		{RunID: "run-acme", Kind: "response", S3Key: "acme/acme-boop/run-acme/response/2-response.json", Uploaded: true},
		{RunID: "run-other", Kind: "response", S3Key: "other/other-repo/run-other/response/1-response.json", Uploaded: true},
	} {
		if err := st.RecordArtifact(ctx, a); err != nil {
			t.Fatalf("seed artifact: %v", err)
		}
	}

	// A real presign client pointed at a stub so the handler
	// reaches the presign call; the stub answers 200 so minio's
	// connect check passes and the URL comes back signed.
	presignStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte("<Result/>"))
	}))
	t.Cleanup(presignStub.Close)
	client := artifacts.NewFromConfig(artifacts.Config{
		Endpoint: presignStub.URL, Bucket: "boop-artifacts",
		AccessKey: "k", SecretKey: "s", UseSSL: false,
	})
	if !client.Configured() {
		t.Fatal("presign client should be configured")
	}

	h := &Handler{
		cfg:             Config{JobTokenSecret: "test-job-token-secret"},
		store:           st,
		logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		artifactsClient: client,
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tenants/{id}/runs/{runID}/artifacts/{ref}/download",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, h.TenantArtifactsDownload)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func boop378Get(t *testing.T, srv *httptest.Server, path string) (int, string) {
	t.Helper()
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	token := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)
	req, _ := http.NewRequest(http.MethodGet, srv.URL+path, nil)
	req.AddCookie(&http.Cookie{Name: "boop_session", Value: token})
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(raw)
}

func TestBOOP378_DownloadByArtifactID(t *testing.T) {
	srv, st := newBOOP378Fixture(t)
	arts, err := st.ListArtifacts(context.Background(), "run-acme")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(arts) != 2 {
		t.Fatalf("artifacts = %d, want 2", len(arts))
	}

	// Each id resolves its OWN s3_key — the two same-kind
	// artifacts no longer collapse onto the first row.
	download := func(id int64) map[string]any {
		t.Helper()
		code, body := boop378Get(t, srv, "/api/tenants/acme/runs/run-acme/artifacts/"+strconv.FormatInt(id, 10)+"/download")
		if code != http.StatusOK {
			t.Fatalf("download %d status = %d; body=%s", id, code, body)
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(body), &m); err != nil {
			t.Fatalf("decode: %v", err)
		}
		return m
	}
	first := download(arts[0].ID)
	second := download(arts[1].ID)
	if first["key"] == second["key"] {
		t.Errorf("two same-kind artifacts resolved one key: %v", first["key"])
	}
	if first["key"] != arts[0].S3Key || second["key"] != arts[1].S3Key {
		t.Errorf("keys wrong: %v / %v, want %s / %s", first["key"], second["key"], arts[0].S3Key, arts[1].S3Key)
	}
	if first["url"] == "" || first["expires_at"] == "" {
		t.Errorf("presign shape wrong: %v", first)
	}
}

func TestBOOP378_CrossTenantAndUnknown(t *testing.T) {
	srv, st := newBOOP378Fixture(t)
	otherArts, err := st.ListArtifacts(context.Background(), "run-other")
	if err != nil {
		t.Fatalf("list: %v", err)
	}

	// Another tenant's artifact id, requested under acme's run:
	// 404, never 403 — matching assertRunInTenant's shape.
	code, body := boop378Get(t, srv, "/api/tenants/acme/runs/run-acme/artifacts/"+strconv.FormatInt(otherArts[0].ID, 10)+"/download")
	if code != http.StatusNotFound {
		t.Errorf("cross-tenant artifact status = %d, want 404; body=%s", code, body)
	}

	// An unknown id: 404 with the artifact-not-found shape.
	code, body = boop378Get(t, srv, "/api/tenants/acme/runs/run-acme/artifacts/999999/download")
	if code != http.StatusNotFound {
		t.Errorf("unknown artifact status = %d; body=%s", code, body)
	}

	// A non-numeric ref falls through to the kind resolver; an
	// unknown kind is the 400 a mistyped kind always got.
	code, _ = boop378Get(t, srv, "/api/tenants/acme/runs/run-acme/artifacts/not-a-number/download")
	if code != http.StatusBadRequest {
		t.Errorf("garbage ref status = %d, want 400 (kind validation)", code)
	}

	// The kind route still works for the summary tab.
	code, body = boop378Get(t, srv, "/api/tenants/acme/runs/run-acme/artifacts/response/download")
	if code != http.StatusOK {
		t.Fatalf("kind route status = %d; body=%s", code, body)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(body), &m); err != nil {
		t.Fatalf("decode kind route: %v", err)
	}
	if m["key"] == "" {
		t.Errorf("kind route lost its key: %v", m)
	}
	_ = st
}
