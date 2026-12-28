package webhook

// BOOP-126: the on-demand re-review of an already-reviewed SHA.
// A succeeded Job becomes a lineage re-run (-r{N}, parent_run_id
// anchored, audit row flagged); an active Job still 409s; the
// webhook dedupe is untouched.

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"golang.org/x/time/rate"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func newBOOP377Fixture(t *testing.T, jobStatus string) (*httptest.Server, *store.Store) {
	return newBOOP377FixtureWithRun(t, jobStatus, store.StatusSucceeded)
}

// newBOOP377FixtureWithRun is the same fixture with the prior run's
// status controllable: BOOP-510 needs a running row to prove the
// guard leaves the crash-recovery resume alone.
func newBOOP377FixtureWithRun(t *testing.T, jobStatus string, runStatus store.RunStatus) (*httptest.Server, *store.Store) {
	t.Helper()
	// The GitHub stub answers the three REST reads the on-demand
	// path makes: the installation token, the PR fetch, and the
	// prior-review comment listing.
	mux := http.NewServeMux()
	mux.HandleFunc("POST /app/installations/42/access_tokens", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"token": "ghs_test-token", "expires_at": "2099-01-01T00:00:00Z",
		})
	})
	mux.HandleFunc("GET /repos/acme/boop/pulls/7", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"number": 7, "title": "Add the thing", "state": "open",
			"head": map[string]any{"sha": "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
			"base": map[string]any{"ref": "main", "sha": "bbbbbbb1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "repo": map[string]any{"private": false, "default_branch": "main"}},
		})
	})
	mux.HandleFunc("GET /repos/acme/boop/issues/7/comments", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("[]"))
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
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed membership: %v", err)
	}

	// The prior run row, matching the Job the kube fake serves.
	now := time.Now().UTC()
	if _, err := st.UpsertRun(ctx, store.Run{
		ID: boop377Canonical, Owner: "acme", Repo: "boop", PRNumber: 7,
		CommitSHA: "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Status:    runStatus,
		StartedAt: now, CreatedAt: now, UpdatedAt: now, TenantID: "acme",
	}); err != nil {
		t.Fatalf("seed prior run: %v", err)
	}

	// The kube fake holds the original Job in the requested state.
	// "none" holds no Job at all: the TTL-reaped prior run a
	// same-SHA re-review walks into (BOOP-510).
	kube := fake.NewSimpleClientset()
	if jobStatus != "none" {
		orig := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{
			Name: boop377Canonical, Namespace: "dev-tools",
		}}
		if jobStatus == "succeeded" {
			orig.Status = batchv1.JobStatus{Succeeded: 1}
		}
		kube = fake.NewSimpleClientset(orig)
	}

	h := &Handler{
		cfg:                    Config{JobTokenSecret: "test-job-token-secret", TargetNamespace: "dev-tools"},
		store:                  st,
		logger:                 slog.New(slog.NewJSONHandler(io.Discard, nil)),
		ghClient:               mgr,
		kube:                   kube,
		feedbackLimiters:       map[int64]*rate.Limiter{},
		onDemandReviewLimiters: map[string]*rate.Limiter{},
	}
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatalf("session manager: %v", err)
	}
	authH, err := auth.NewHandler(auth.Config{Sessions: sessions, Store: st}, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("auth handler: %v", err)
	}
	mux2 := http.NewServeMux()
	mux2.HandleFunc("POST /api/tenants/{id}/prs/{owner}/{repo}/{number}/review",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, h.TenantOnDemandReview)))
	srv := httptest.NewServer(mux2)
	t.Cleanup(srv.Close)
	return srv, st
}

func boop377Post(t *testing.T, srv *httptest.Server, token string) (int, map[string]any) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/tenants/acme/prs/acme/boop/7/review", nil)
	if token != "" {
		req.AddCookie(&http.Cookie{Name: "boop_session", Value: token})
	}
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	defer res.Body.Close()
	var body map[string]any
	_ = json.NewDecoder(res.Body).Decode(&body)
	return res.StatusCode, body
}

// BOOP-510: the prior review's Job TTL-reaped, so the slot check
// finds nothing — but the runs row does. The on-demand re-review
// must still take the -r1 name and anchor the parent; otherwise the
// runner resumes the prior run's passed stages and refuses to review
// (the 2026-11-12 PR #973 no-op).
func TestBOOP510_OnDemandRerunWhenPriorJobGone(t *testing.T) {
	srv, st := newBOOP377Fixture(t, "none")
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	token := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)

	code, body := boop377Post(t, srv, token)
	if code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%v", code, body)
	}
	if body["status"] != "rerun" {
		t.Errorf("status = %v, want rerun", body["status"])
	}
	if body["run_id"] != boop377Attempt(1) {
		t.Errorf("run_id = %v, want the -r1 name", body["run_id"])
	}

	// The new run row carries parent_run_id anchored on the prior.
	got, err := st.GetRun(context.Background(), boop377Attempt(1))
	if err != nil {
		t.Fatalf("rerun row: %v", err)
	}
	if got.ParentRunID != boop377Canonical {
		t.Errorf("parent_run_id = %q, want the prior run", got.ParentRunID)
	}

	// The audit row names the rerun and the prior run, same as the
	// succeeded-Job path — the resolver is the submit guard here.
	events, err := st.ListAuditEvents(context.Background(), 100)
	if err != nil {
		t.Fatalf("audit list: %v", err)
	}
	var audited bool
	for _, e := range events {
		if e.Action != "pr.review_now" {
			continue
		}
		var d map[string]any
		if err := json.Unmarshal([]byte(e.Details), &d); err != nil {
			t.Fatalf("audit details: %v", err)
		}
		if d["rerun"] == true && d["prior_run"] == boop377Canonical {
			audited = true
		}
	}
	if !audited {
		t.Errorf("no pr.review_now audit row with rerun + prior_run: %+v", events)
	}
}

// BOOP-510 (PR #979 F2): a running canonical row is the
// crash-recovery path, not a completed prior review. The guard must
// not rename it: the new pod resumes the same run id (BOOP-370), and
// a -r{N} name would strand that resume on a run it never reads.
func TestBOOP510_RunningRowKeepsTheCanonicalName(t *testing.T) {
	srv, st := newBOOP377FixtureWithRun(t, "none", store.StatusRunning)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	token := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)

	code, body := boop377Post(t, srv, token)
	if code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%v", code, body)
	}
	if body["status"] != "queued" {
		t.Errorf("status = %v, want queued (no rerun for a running row)", body["status"])
	}
	if body["run_id"] != boop377Canonical {
		t.Errorf("run_id = %v, want the canonical name", body["run_id"])
	}
	got, err := st.GetRun(context.Background(), boop377Canonical)
	if err != nil {
		t.Fatalf("canonical row: %v", err)
	}
	if got.ParentRunID != "" {
		t.Errorf("parent_run_id = %q, want empty (the resume keeps the same run)", got.ParentRunID)
	}
}

func TestBOOP377_RereviewSucceededSHA(t *testing.T) {
	srv, st := newBOOP377Fixture(t, "succeeded")
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	token := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)

	code, body := boop377Post(t, srv, token)
	if code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202; body=%v", code, body)
	}
	if body["status"] != "rerun" {
		t.Errorf("status = %v, want rerun", body["status"])
	}
	if body["run_id"] != boop377Attempt(1) {
		t.Errorf("run_id = %v, want the -r1 name", body["run_id"])
	}

	// The new run row carries parent_run_id anchored on the prior.
	got, err := st.GetRun(context.Background(), boop377Attempt(1))
	if err != nil {
		t.Fatalf("rerun row: %v", err)
	}
	if got.ParentRunID != boop377Canonical {
		t.Errorf("parent_run_id = %q, want the prior run", got.ParentRunID)
	}

	// The audit row flags the rerun and names the prior run.
	events, err := st.ListAuditEvents(context.Background(), 100)
	if err != nil {
		t.Fatalf("audit list: %v", err)
	}
	var found bool
	for _, e := range events {
		if e.Action != "pr.review_now" {
			continue
		}
		var d map[string]any
		if err := json.Unmarshal([]byte(e.Details), &d); err != nil {
			t.Fatalf("audit details: %v", err)
		}
		if d["rerun"] == true && d["prior_run"] == boop377Canonical {
			found = true
		}
	}
	if !found {
		t.Errorf("no pr.review_now audit row with rerun + prior_run: %+v", events)
	}

	// A second re-review takes the -r2 slot: re-runs coexist
	// instead of colliding on a name.
	code, body = boop377Post(t, srv, token)
	if code != http.StatusAccepted || body["run_id"] != boop377Attempt(2) {
		t.Errorf("second re-review = %d/%v, want 202/-r2", code, body["run_id"])
	}
}

func TestBOOP377_ActiveSHAStill409s(t *testing.T) {
	srv, _ := newBOOP377Fixture(t, "active")
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	token := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)

	code, body := boop377Post(t, srv, token)
	if code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body=%v", code, body)
	}
	if body["status"] != "duplicate" {
		t.Errorf("status = %v, want duplicate", body["status"])
	}
}

func TestBOOP377_UnauthenticatedIs401(t *testing.T) {
	srv, _ := newBOOP377Fixture(t, "succeeded")
	code, _ := boop377Post(t, srv, "")
	if code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", code)
	}
}

// boop377Canonical is the canonical run id of the fixture's prior
// run: the run identity's canonical attempt (BOOP-522). The prior
// run's id is not an arbitrary string any more: it is the identity
// the receiver computes, so the on-demand path finds it.
var boop377Canonical = reviewJobName("acme", "acme", "boop", 7, "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 0)

// boop377Attempt is the id of the re-review that takes the given
// attempt.
func boop377Attempt(attempt int) string {
	return reviewJobName("acme", "acme", "boop", 7, "aaaaaaa1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", attempt)
}
