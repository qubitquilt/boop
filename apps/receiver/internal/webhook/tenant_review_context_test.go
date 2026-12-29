package webhook

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func TestTenantReviewContext(t *testing.T) {
	st := storetest.Open(t)
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()

	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme Corp",
		Plan:           store.PlanFree,
		StorageQuotaGB: 10,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "other",
		DisplayName:    "Other Corp",
		Plan:           store.PlanFree,
		StorageQuotaGB: 10,
	}); err != nil {
		t.Fatalf("seed other tenant: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID:    "acme",
		UserID:      777,
		Role:        store.RoleMember,
		GitHubLogin: "bob",
	}); err != nil {
		t.Fatalf("seed member: %v", err)
	}
	if _, err := st.UpsertRepoLearnings(ctx, store.RepoLearnings{
		TenantID: "acme",
		Owner:    "acme",
		Repo:     "widget",
		Body:     "# Learnings\n- Always validate input.\n",
		Revision: 0,
	}); err != nil {
		t.Fatalf("seed learnings: %v", err)
	}
	rule, err := st.CreateMinedRule(ctx, store.MinedRule{
		TenantID:   "acme",
		RuleBody:   "Always check errors before using values.",
		SourcePRs:  []byte("[12]"),
		Confidence: 0.9,
	})
	if err != nil {
		t.Fatalf("seed mined rule: %v", err)
	}
	if _, err := st.ApproveMinedRule(ctx, "acme", rule.ID, "alice"); err != nil {
		t.Fatalf("approve mined rule: %v", err)
	}
	if _, err := st.CreateMinedRule(ctx, store.MinedRule{
		TenantID:   "acme",
		RuleBody:   "Unapproved candidate rule must not be returned.",
		SourcePRs:  []byte("[13]"),
		Confidence: 0.5,
	}); err != nil {
		t.Fatalf("seed candidate mined rule: %v", err)
	}

	wh := &Handler{
		cfg:    Config{JobTokenSecret: "test-job-token-secret", ModelRoutingJSON: `{"small":"fast-model"}`},
		store:  st,
		logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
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
	mux.HandleFunc("GET /api/tenants/{id}/review-context", authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantReviewContext)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	memberTok := sessionToken(t, sessions, "acme", 777, store.RoleMember)

	t.Run("unauthenticated returns 401", func(t *testing.T) {
		status, _ := tenantAPIGet(t, srv, "", "/api/tenants/acme/review-context")
		if status != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401", status)
		}
	})

	t.Run("non-member returns 403", func(t *testing.T) {
		status, _ := tenantAPIGet(t, srv, memberTok, "/api/tenants/other/review-context")
		if status != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", status)
		}
	})

	t.Run("member gets review context with approved rules and repo learnings", func(t *testing.T) {
		status, body := tenantAPIGet(t, srv, memberTok, "/api/tenants/acme/review-context?owner=acme&repo=widget")
		if status != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", status, body)
		}
		var got map[string]any
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got["tenant_id"] != "acme" {
			t.Fatalf("tenant_id = %v, want acme", got["tenant_id"])
		}
		if got["model_routing_json"] != `{"small":"fast-model"}` {
			t.Fatalf("model_routing_json = %v", got["model_routing_json"])
		}
		rules, ok := got["approved_mined_rules"].([]any)
		if !ok || len(rules) != 1 {
			t.Fatalf("approved_mined_rules = %#v, want 1 rule", got["approved_mined_rules"])
		}
		learning, ok := got["repo_learnings"].(map[string]any)
		if !ok || learning["owner"] != "acme" || learning["repo"] != "widget" {
			t.Fatalf("repo_learnings = %#v", got["repo_learnings"])
		}
		for _, forbidden := range []string{"openrouter_api_key", "api_key", "secret", "token", "dsn"} {
			if _, exists := got[forbidden]; exists {
				t.Fatalf("response unexpectedly exposed %q", forbidden)
			}
		}
	})
}
