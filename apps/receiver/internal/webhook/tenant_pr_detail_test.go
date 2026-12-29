package webhook

// BOOP-122: the PR detail endpoint's handler behavior — one
// member-gated GET that answers the whole PR view, 404 for a
// cross-tenant probe, and github_fresh: false when the live
// fetch did not run.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
	"golang.org/x/time/rate"
)

func newBOOP373Fixture(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	st := storetest.Open(t)
	ctx := context.Background()
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID: "acme", DisplayName: "Acme Corp", Plan: store.PlanFree, OpenRouterAPIKeyEnc: []byte("test-byok-key"), StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertMembership(ctx, store.Membership{
		TenantID: "acme", UserID: 4242, Role: store.RoleAdmin, GitHubLogin: "alice",
	}); err != nil {
		t.Fatalf("seed membership: %v", err)
	}
	if _, err := st.UpsertPR(ctx, store.PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
		HeadSHA: "aaaaaaa", Title: "Add the thing", State: store.PRStateOpen,
		AuthorLogin: "alice", AuthorUserID: 4242,
	}); err != nil {
		t.Fatalf("seed pr: %v", err)
	}
	// The BOOP-119 facts, as a fetch would have stamped them.
	draft := true
	mergeable := false
	two := 2
	hundred := 100
	three := 3
	updatedAt := time.Date(2026, 10, 11, 12, 0, 0, 0, time.UTC)
	if err := st.StampPRGitHubFacts(ctx, "acme", "acme", "boop", 7, store.PRGitHubFacts{
		Body: "the body", Draft: &draft, Mergeable: &mergeable,
		MergeableState: "clean", Additions: &hundred, Deletions: &two,
		ChangedFiles: &three, Commits: &three, ReviewComments: &two,
		Labels:             []string{"bug", "api"},
		RequestedReviewers: []string{"bob"},
		AuthorAssociation:  "MEMBER",
		GitHubUpdatedAt:    &updatedAt,
	}); err != nil {
		t.Fatalf("stamp facts: %v", err)
	}
	// Two runs on the PR with telemetry, plus one on another PR.
	for i, runID := range []string{"boop-acme-boop-7-aaaaaaa", "boop-acme-boop-7-bbbbbbb-r1"} {
		at := time.Now().UTC().Add(-time.Duration(2-i) * time.Hour)
		ended := at.Add(30 * time.Second)
		if _, err := st.UpsertRun(ctx, store.Run{
			ID: runID, Owner: "acme", Repo: "boop", PRNumber: 7,
			CommitSHA: "aaaaaaa", Status: store.StatusSucceeded,
			StartedAt: at, EndedAt: &ended, TenantID: "acme",
		}); err != nil {
			t.Fatalf("seed run %s: %v", runID, err)
		}
		if err := st.RecordTelemetry(ctx, store.Telemetry{
			RunID: runID, Model: "test-model",
			InputTokens: 100, OutputTokens: 50, TotalTokens: 150,
			CostUSD: 0.01, StepCount: 3, RecordedAt: at,
		}); err != nil {
			t.Fatalf("seed telemetry %s: %v", runID, err)
		}
	}
	// One open + one resolved pr_finding, and one on another PR.
	fpOpen := store.PRFindingFingerprint("economy", "a.go", 10, "wasteful")
	fpResolved := store.PRFindingFingerprint("correctness", "b.go", 20, "off-by-one")
	for _, seed := range []struct {
		fingerprint, headline, runID string
	}{{fpOpen, "wasteful call", "boop-acme-boop-7-aaaaaaa"}, {fpResolved, "off-by-one", "boop-acme-boop-7-aaaaaaa"}} {
		if _, err := st.UpsertPRFinding(ctx, store.PRFinding{
			TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
			Fingerprint: seed.fingerprint, Lens: "economy", Severity: "high",
			Path: "a.go", Line: 10, Headline: seed.headline,
			FirstSeenRunID: seed.runID, LastSeenRunID: seed.runID,
		}); err != nil {
			t.Fatalf("seed pr finding: %v", err)
		}
	}
	if err := st.MarkPRFindingResolved(ctx, "acme", "acme", "boop", 7, fpResolved, "boop-acme-boop-7-bbbbbbb-r1"); err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if _, err := st.UpsertPR(ctx, store.PR{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 8, State: store.PRStateOpen,
	}); err != nil {
		t.Fatalf("seed other pr: %v", err)
	}
	if _, err := st.UpsertPRFinding(ctx, store.PRFinding{
		TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 8,
		Fingerprint: store.PRFindingFingerprint("lens", "c.go", 1, "elsewhere"),
		Lens:        "lens", Severity: "info", Headline: "elsewhere",
	}); err != nil {
		t.Fatalf("seed other-pr finding: %v", err)
	}

	wh := &Handler{
		cfg:                    Config{JobTokenSecret: "test-job-token-secret"},
		store:                  st,
		logger:                 slog.New(slog.NewJSONHandler(io.Discard, nil)),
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
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/tenants/{id}/prs/{owner}/{repo}/{number}",
		authH.RequireSession(authH.RequireTenantRole(store.RoleMember, wh.TenantPRDetail)))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

func TestBOOP373_PRDetail(t *testing.T) {
	srv, _ := newBOOP373Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	member := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/tenants/acme/prs/acme/boop/7", nil)
	req.AddCookie(&http.Cookie{Name: "boop_session", Value: member})
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(res.Body)
		t.Fatalf("status = %d, want 200; body=%s", res.StatusCode, body)
	}
	var got TenantPRDetailResponse
	if err := json.NewDecoder(res.Body).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}

	// Header: the feed fields plus the fetched facts, nil-preserved.
	if got.PR.Title != "Add the thing" || got.PR.AuthorLogin != "alice" {
		t.Errorf("header fields missing: %+v", got.PR)
	}
	if got.PR.Draft == nil || !*got.PR.Draft || got.PR.Mergeable == nil || *got.PR.Mergeable {
		t.Errorf("tri-state facts wrong: draft=%v mergeable=%v", got.PR.Draft, got.PR.Mergeable)
	}
	if got.PR.Additions == nil || *got.PR.Additions != 100 || got.PR.Commits == nil || *got.PR.Commits != 3 {
		t.Errorf("count facts wrong: %+v", got.PR)
	}
	if len(got.PR.Labels) != 2 || got.PR.AuthorAssociation != "MEMBER" {
		t.Errorf("label/association facts wrong: %+v", got.PR)
	}
	// No live fetch in the fixture (ghClient nil) → the cached row
	// answers with github_fresh: false and a 200.
	if got.GitHubFresh {
		t.Error("github_fresh = true without a configured client")
	}

	// Runs: only this PR's two, newest first.
	if len(got.Runs) != 2 {
		t.Fatalf("runs = %d, want 2", len(got.Runs))
	}
	if got.Runs[0].ID != "boop-acme-boop-7-bbbbbbb-r1" {
		t.Errorf("newest-first violated: %s", got.Runs[0].ID)
	}

	// Rollups.
	if got.FindingsRollup.ByState["open"] != 1 || got.FindingsRollup.ByState["resolved"] != 1 {
		t.Errorf("findings by_state = %v", got.FindingsRollup.ByState)
	}
	if got.TelemetryRollup.RunCount != 2 || got.TelemetryRollup.SuccessCount != 2 || got.TelemetryRollup.CostUSD < 0.0199 {
		t.Errorf("telemetry rollup = %+v", got.TelemetryRollup)
	}

	// Findings carry the full rows for the filterable table —
	// open AND resolved — and the other PR's finding stays out.
	if len(got.Findings) != 2 {
		t.Fatalf("findings = %d, want 2 (one open, one resolved)", len(got.Findings))
	}
	if got.FindingsTruncated {
		t.Error("findings_truncated = true on a PR with 2 findings")
	}
	if got.FindingsTotal != 2 {
		t.Errorf("findings_total = %d, want 2", got.FindingsTotal)
	}
	byState := map[string]TenantPRFindingResponse{}
	for _, f := range got.Findings {
		byState[f.State] = f
	}
	if byState["open"].Headline != "wasteful call" {
		t.Errorf("open row wrong: %+v", byState["open"])
	}
	if byState["resolved"].Headline != "off-by-one" || byState["resolved"].ResolvedRunID != "boop-acme-boop-7-bbbbbbb-r1" {
		t.Errorf("resolved row wrong: %+v", byState["resolved"])
	}
}

func TestBOOP373_PRDetailAuth(t *testing.T) {
	srv, _ := newBOOP373Fixture(t)
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")

	t.Run("unauthenticated is 401", func(t *testing.T) {
		res, err := srv.Client().Get(srv.URL + "/api/tenants/acme/prs/acme/boop/7")
		if err != nil {
			t.Fatalf("GET: %v", err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized {
			t.Errorf("status = %d, want 401", res.StatusCode)
		}
	})

	t.Run("non-member is 403", func(t *testing.T) {
		// carol is only a member of "other"; the path tenant is acme.
		other := tokenFor(t, sessions, "other", 888, store.RoleAdmin)
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/tenants/acme/prs/acme/boop/7", nil)
		req.AddCookie(&http.Cookie{Name: "boop_session", Value: other})
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET: %v", err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Errorf("status = %d, want 403", res.StatusCode)
		}
	})

	t.Run("unknown pr is 404", func(t *testing.T) {
		member := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/tenants/acme/prs/acme/boop/99", nil)
		req.AddCookie(&http.Cookie{Name: "boop_session", Value: member})
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET: %v", err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusNotFound {
			t.Errorf("status = %d, want 404", res.StatusCode)
		}
	})
}

// F1: the array caps at the 200 newest-seen while the rollup
// counts every row — findings_truncated is keyed off that gap.
func TestBOOP373_FindingsTruncationFlag(t *testing.T) {
	srv, st := newBOOP373Fixture(t)
	ctx := context.Background()
	// The fixture seeded 2 findings; push the PR past the 200-row
	// cap.
	for i := 0; i < 210; i++ {
		fp := store.PRFindingFingerprint("lens", "flood.go", int64(i), fmt.Sprintf("flood %d", i))
		if _, err := st.UpsertPRFinding(ctx, store.PRFinding{
			TenantID: "acme", Owner: "acme", Repo: "boop", PRNumber: 7,
			Fingerprint: fp, Lens: "lens", Severity: "info",
			Headline:       fmt.Sprintf("flood %d", i),
			FirstSeenRunID: "run-1", LastSeenRunID: "run-1",
		}); err != nil {
			t.Fatalf("seed flood %d: %v", i, err)
		}
	}
	sessions, _ := auth.NewSessionManager("test-session-jwt-secret")
	token := tokenFor(t, sessions, "acme", 4242, store.RoleAdmin)
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/tenants/acme/prs/acme/boop/7", nil)
	req.AddCookie(&http.Cookie{Name: "boop_session", Value: token})
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer res.Body.Close()
	var got TenantPRDetailResponse
	if err := json.NewDecoder(res.Body).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Findings) != 200 {
		t.Errorf("findings = %d, want the 200-row cap", len(got.Findings))
	}
	if !got.FindingsTruncated {
		t.Error("findings_truncated = false with 212 rows on the PR")
	}
	if got.FindingsTotal != 212 {
		t.Errorf("findings_total = %d, want 212", got.FindingsTotal)
	}
	// The rollup is the whole truth: it counts every row.
	total := int64(0)
	for _, n := range got.FindingsRollup.ByState {
		total += n
	}
	if total != 212 {
		t.Errorf("rollup total = %d, want 212 (2 seeded + 210 flood)", total)
	}
}
