package webhook

// BOOP-125: the join and the act, end to end. The findings POST
// maps posted comment ids to review-thread node ids (one GraphQL
// query), and the prior_findings POST resolves the thread behind
// every finding it just resolved. A GraphQL failure degrades to
// a log line on both sides — the internal state stays
// authoritative.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
)

func newBOOP376Fixture(t *testing.T, graphql atomic.Value) (*httptest.Server, *store.Store) {
	t.Helper()
	// The GitHub stub serves the installation-token REST call and
	// whatever /graphql behavior the test swaps in.
	mux := http.NewServeMux()
	mux.HandleFunc("POST /app/installations/42/access_tokens", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"token": "ghs_test-token", "expires_at": "2099-01-01T00:00:00Z",
		})
	})
	mux.HandleFunc("POST /graphql", func(w http.ResponseWriter, r *http.Request) {
		h, ok := graphql.Load().(http.HandlerFunc)
		if !ok {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		h(w, r)
	})
	ghStub := httptest.NewServer(mux)
	t.Cleanup(ghStub.Close)

	endpoints, err := boopgithub.FromBase(ghStub.URL)
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa key: %v", err)
	}
	mgr := boopgithub.NewManager(boopgithub.AppConfig{AppID: 1, PrivateKey: priv, Endpoints: endpoints})

	st := storetest.Open(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "acme", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	acme, err := st.GetTenant(ctx, "acme")
	if err != nil {
		t.Fatalf("get tenant: %v", err)
	}
	instID := int64(42)
	acme.GitHubAppID = &instID
	if _, err := st.UpsertTenant(ctx, acme); err != nil {
		t.Fatalf("upsert tenant: %v", err)
	}
	for _, runID := range []string{"run-1", "run-2"} {
		now := time.Now().UTC()
		if _, err := st.UpsertRun(ctx, store.Run{
			ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
			CommitSHA: "abc1234", Status: store.StatusSucceeded,
			StartedAt: now, CreatedAt: now, UpdatedAt: now, TenantID: "acme",
		}); err != nil {
			t.Fatalf("seed run %s: %v", runID, err)
		}
	}

	h := &Handler{
		cfg:      Config{JobTokenSecret: "test-job-token-secret"},
		store:    st,
		logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		ghClient: mgr,
	}
	mux2 := http.NewServeMux()
	mux2.HandleFunc("POST /api/runs/{id}/findings", h.RecordFindings)
	mux2.HandleFunc("POST /api/runs/{id}/prior_findings", h.PriorFindingsPost)
	srv := httptest.NewServer(mux2)
	t.Cleanup(srv.Close)
	return srv, st
}

func post376JSON(t *testing.T, srv *httptest.Server, path, runID string, body any) (*http.Response, string) {
	t.Helper()
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(b))
	req.Header.Set("X-BOOP-Runner-Token", boop374Token(t, runID))
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	return res, string(raw)
}

func TestBOOP376_FindingsPostMapsThreads(t *testing.T) {
	var graphql atomic.Value
	graphql.Store(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{
				"repository": map[string]any{
					"pullRequest": map[string]any{
						"reviewThreads": map[string]any{
							"pageInfo": map[string]any{"hasNextPage": false},
							"nodes": []map[string]any{
								{"id": "THR_A", "isResolved": false, "comments": map[string]any{"nodes": []map[string]any{{"databaseId": 9001}}}},
								{"id": "THR_B", "isResolved": false, "comments": map[string]any{"nodes": []map[string]any{{"databaseId": 9002}}}},
							},
						},
					},
				},
			},
		})
	}))
	srv, st := newBOOP376Fixture(t, graphql)

	path := "a.go"
	line := 10
	res, respBody := post376JSON(t, srv, "/api/runs/run-1/findings", "run-1", map[string]any{
		"findings": []map[string]any{
			{"id": "F1", "lens": "economy", "severity": "low", "path": &path, "line": &line,
				"headline": "wasteful call", "rationale": "the loop skips the last element", "posted": true, "posted_comment_id": 9001},
			{"id": "F2", "lens": "correctness", "severity": "high", "path": &path, "line": &line,
				"headline": "off-by-one", "rationale": "the index starts at 1", "posted": true, "posted_comment_id": 9002},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body=%s", res.StatusCode, respBody)
	}
	_ = respBody

	fpA := store.PRFindingFingerprint("economy", "a.go", 10, "wasteful call")
	fpB := store.PRFindingFingerprint("correctness", "a.go", 10, "off-by-one")
	if _, err := st.UpsertPRFinding(context.Background(), store.PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fpA, Lens: "economy", Severity: "low", Headline: "wasteful call",
	}); err != nil {
		t.Fatalf("seed finding A: %v", err)
	}
	if _, err := st.UpsertPRFinding(context.Background(), store.PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fpB, Lens: "correctness", Severity: "high", Headline: "off-by-one",
	}); err != nil {
		t.Fatalf("seed finding B: %v", err)
	}
	// Re-post the same findings: the mapping now finds the seeded
	// rows and stamps both node ids.
	res, _ = post376JSON(t, srv, "/api/runs/run-1/findings", "run-1", map[string]any{
		"findings": []map[string]any{
			{"id": "F1", "lens": "economy", "severity": "low", "path": &path, "line": &line,
				"headline": "wasteful call", "rationale": "the loop skips the last element", "posted": true, "posted_comment_id": 9001},
			{"id": "F2", "lens": "correctness", "severity": "high", "path": &path, "line": &line,
				"headline": "off-by-one", "rationale": "the index starts at 1", "posted": true, "posted_comment_id": 9002},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("second post status = %d", res.StatusCode)
	}
	a, err := st.GetPRFinding(context.Background(), "acme", "acme", "boop", 7, fpA)
	if err != nil {
		t.Fatalf("read A: %v", err)
	}
	b, err := st.GetPRFinding(context.Background(), "acme", "acme", "boop", 7, fpB)
	if err != nil {
		t.Fatalf("read B: %v", err)
	}
	if a.GitHubThreadNodeID != "THR_A" || a.PostedCommentID != 9001 {
		t.Errorf("finding A thread mapping wrong: %+v", a)
	}
	if b.GitHubThreadNodeID != "THR_B" || b.PostedCommentID != 9002 {
		t.Errorf("finding B thread mapping wrong: %+v", b)
	}
}

func TestBOOP376_ResolveOnTransition(t *testing.T) {
	var graphql atomic.Value
	graphql.Store(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Query string `json:"query"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(body.Query, "resolveReviewThread") {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"resolveReviewThread": map[string]any{
						"thread": map[string]any{"id": "THR_A", "isResolved": true},
					},
				},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{
				"repository": map[string]any{
					"pullRequest": map[string]any{
						"reviewThreads": map[string]any{
							"pageInfo": map[string]any{"hasNextPage": false},
							"nodes": []map[string]any{
								{"id": "THR_A", "isResolved": false, "comments": map[string]any{"nodes": []map[string]any{{"databaseId": 9001}}}},
							},
						},
					},
				},
			},
		})
	}))
	srv, st := newBOOP376Fixture(t, graphql)
	ctx := context.Background()

	fp := store.PRFindingFingerprint("economy", "a.go", 10, "wasteful call")
	if _, err := st.UpsertPRFinding(ctx, store.PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fp, Lens: "economy", Severity: "low",
		Path: "a.go", Line: 10, Headline: "wasteful call",
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	path := "a.go"
	line := 10
	res, _ := post376JSON(t, srv, "/api/runs/run-1/findings", "run-1", map[string]any{
		"findings": []map[string]any{
			{"id": "F1", "lens": "economy", "severity": "low", "path": &path, "line": &line,
				"headline": "wasteful call", "rationale": "the loop skips the last element", "posted": true, "posted_comment_id": 9001},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("findings status = %d", res.StatusCode)
	}

	// A not-verifiable verdict must not resolve the thread. Each
	// verdict gets its own finding id — one run classifies a
	// finding once, and the idempotency gate keys on
	// (run_id, finding_id).
	res, _ = post376JSON(t, srv, "/api/runs/run-2/prior_findings", "run-2", map[string]any{
		"findings": []map[string]any{
			{"finding_id": "F1-nv", "status": "not-verifiable", "fingerprint": fp},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("nv status = %d", res.StatusCode)
	}
	row, _ := st.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
	if row.State != store.PRFindingOpen || !row.GitHubResolvedAt.IsZero() {
		t.Errorf("not-verifiable moved GitHub state: %+v", row)
	}

	// The fixed verdict resolves internally AND on GitHub.
	res, _ = post376JSON(t, srv, "/api/runs/run-2/prior_findings", "run-2", map[string]any{
		"findings": []map[string]any{
			{"finding_id": "F1-fix", "status": "fixed", "fingerprint": fp},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("fixed status = %d", res.StatusCode)
	}
	row, _ = st.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
	if row.State != store.PRFindingResolved || row.GitHubResolvedAt.IsZero() {
		t.Errorf("fixed did not resolve both sides: %+v", row)
	}
}

func TestBOOP376_ResolveFailureKeepsRunGreen(t *testing.T) {
	var graphql atomic.Value
	graphql.Store(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Query string `json:"query"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(body.Query, "resolveReviewThread") {
			// GitHub errors the mutation every time.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errors": []map[string]any{{"message": "Thread is already resolved"}},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{
				"repository": map[string]any{
					"pullRequest": map[string]any{
						"reviewThreads": map[string]any{
							"pageInfo": map[string]any{"hasNextPage": false},
							"nodes": []map[string]any{
								{"id": "THR_A", "isResolved": false, "comments": map[string]any{"nodes": []map[string]any{{"databaseId": 9001}}}},
							},
						},
					},
				},
			},
		})
	}))
	srv, st := newBOOP376Fixture(t, graphql)
	ctx := context.Background()

	fp := store.PRFindingFingerprint("economy", "a.go", 10, "wasteful call")
	if _, err := st.UpsertPRFinding(ctx, store.PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		Fingerprint: fp, Lens: "economy", Severity: "low",
		Path: "a.go", Line: 10, Headline: "wasteful call",
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	path := "a.go"
	line := 10
	res, _ := post376JSON(t, srv, "/api/runs/run-1/findings", "run-1", map[string]any{
		"findings": []map[string]any{
			{"id": "F1", "lens": "economy", "severity": "low", "path": &path, "line": &line,
				"headline": "wasteful call", "rationale": "the loop skips the last element", "posted": true, "posted_comment_id": 9001},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("findings status = %d", res.StatusCode)
	}
	res, _ = post376JSON(t, srv, "/api/runs/run-2/prior_findings", "run-2", map[string]any{
		"findings": []map[string]any{
			{"finding_id": "F1", "status": "fixed", "fingerprint": fp},
		},
	})
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("fixed status = %d, want 204 (failure must not fail the run)", res.StatusCode)
	}
	// Internally resolved; GitHub-side stamp absent; attempts
	// reflect the one transition.
	row, _ := st.GetPRFinding(ctx, "acme", "acme", "boop", 7, fp)
	if row.State != store.PRFindingResolved || row.ResolvedRunID != "run-2" {
		t.Errorf("internal state wrong: %+v", row)
	}
	if !row.GitHubResolvedAt.IsZero() {
		t.Errorf("github stamp landed despite the failure: %+v", row.GitHubResolvedAt)
	}
	if row.ResolveAttempts != 1 {
		t.Errorf("resolve_attempts = %d, want 1", row.ResolveAttempts)
	}
}
