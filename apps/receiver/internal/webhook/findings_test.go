package webhook

// BOOP-437: the thread map's two halves, pinned against a stub GitHub
// host (the installation-token + /graphql pair the graphql package's
// own tests serve). The mapping half joins the findings batch's
// posted_comment_id against the thread listing's comment databaseIds
// and stamps the pr_findings row's node id; the resolve half spends
// the cached node id. The no-id silence is pinned first, because that
// is what hid the defect: a batch with no posted_comment_id must not
// even query GitHub — before the fix it never did, and nothing in the
// logs said why.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// stubGhClient adapts one prebuilt client into the ghClientAPI seam.
// ClientFor ignores the installation id because the stub host answers
// for every installation; the thread-map paths never touch the App
// bot login or the installations listing, so those two error out —
// a call would mean a new coupling the map must not grow.
type stubGhClient struct{ c *boopgithub.Client }

func (s stubGhClient) ClientFor(int64) *boopgithub.Client { return s.c }

func (s stubGhClient) AppBotLogin(context.Context, int64) (string, error) {
	return "", errors.New("stubGhClient: AppBotLogin is not expected on the thread-map paths")
}

func (s stubGhClient) ListInstallations(context.Context) ([]boopgithub.Installation, error) {
	return nil, errors.New("stubGhClient: ListInstallations is not expected on the thread-map paths")
}

// newThreadStub serves the installation-token POST and a scripted
// /graphql endpoint off one host, then returns the client pointed at
// it plus a recorder of every query body, so tests can assert which
// operation ran — and, for the silence pins, that none did.
func newThreadStub(t *testing.T, graphql func(body string, w http.ResponseWriter)) (*boopgithub.Client, func() []string) {
	t.Helper()
	var calls []string
	mux := http.NewServeMux()
	mux.HandleFunc("POST /app/installations/42/access_tokens", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"token":      "ghs_test-token",
			"expires_at": "2099-01-01T00:00:00Z",
		})
	})
	mux.HandleFunc("POST /graphql", func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body := string(raw)
		calls = append(calls, body)
		graphql(body, w)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	e, err := boopgithub.FromBase(srv.URL)
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa key: %v", err)
	}
	mgr := boopgithub.NewManager(boopgithub.AppConfig{AppID: 1, PrivateKey: priv, Endpoints: e})
	return mgr.ClientFor(42), func() []string { return calls }
}

func newThreadMapHandler(t *testing.T, st *store.Store, client *boopgithub.Client) *Handler {
	t.Helper()
	return newThreadMapHandlerWithLog(t, st, client, io.Discard)
}

// newThreadMapHandlerWithLog lets a test capture the handler's log
// output; the production handler logs to io.Discard under this
// builder, so a WARN the resolve path owes the operator can go
// silently unregressed otherwise.
func newThreadMapHandlerWithLog(t *testing.T, st *store.Store, client *boopgithub.Client, logs io.Writer) *Handler {
	t.Helper()
	return &Handler{
		cfg:      Config{TargetNamespace: "dev-tools"},
		store:    st,
		logger:   slog.New(slog.NewJSONHandler(logs, nil)),
		ghClient: stubGhClient{c: client},
	}
}

// slogRecord is one decoded slog JSONHandler line: the level+msg pair
// the package's log assertions turn on. The nearer neighbor is
// onboarding_test.go's findLogLine, which decodes the same shape but
// fatals on an unparsable line — right when the scan's subject is a
// single expected record. This parse deliberately skips unparsable
// lines instead (boop400_test.go unmarshals its one record the same
// way): a handler-format change must degrade to "record not found",
// not abort a multi-record scan mid-way. Pick by failure mode.
type slogRecord struct {
	Level string `json:"level"`
	Msg   string `json:"msg"`
}

// slogRecords parses a slog JSONHandler buffer into its records.
// Unparsable lines are skipped: the handler never emits them, and a
// log-format change must degrade to "record not found" — the caller's
// not-found branch — rather than a false pass.
func slogRecords(t *testing.T, buf string) []slogRecord {
	t.Helper()
	var recs []slogRecord
	for _, line := range strings.Split(buf, "\n") {
		if line == "" {
			continue
		}
		var rec slogRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			continue // not a log record
		}
		recs = append(recs, rec)
	}
	return recs
}

func seedThreadMapFixtures(t *testing.T, st *store.Store, runID string) {
	t.Helper()
	ctx := context.Background()
	appID := int64(12345)
	if _, err := st.UpsertTenant(ctx, store.Tenant{
		ID:             "acme",
		DisplayName:    "Acme",
		Plan:           store.PlanSolo,
		GitHubAppID:    &appID,
		StorageQuotaGB: 5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	if _, err := st.UpsertRun(ctx, store.Run{
		ID:        runID,
		Owner:     "a",
		Repo:      "b",
		PRNumber:  7,
		CommitSHA: "aaaaaaa",
		BaseRef:   "main",
		TenantID:  "acme",
		Status:    store.StatusRunning,
		StartedAt: time.Now().UTC().Add(-2 * time.Minute),
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
}

// threadListJSON serves one open thread carrying comment 111 and one
// already-resolved thread carrying comment 222 — the resolved one
// must never win a stamp even though its comment id is listed.
func threadListJSON() map[string]any {
	return map[string]any{
		"data": map[string]any{
			"repository": map[string]any{
				"pullRequest": map[string]any{
					"reviewThreads": map[string]any{
						"pageInfo": map[string]any{"hasNextPage": false, "endCursor": ""},
						"nodes": []any{
							map[string]any{
								"id": "THR_open", "isResolved": false,
								"comments": map[string]any{"nodes": []any{map[string]any{"databaseId": 111}}},
							},
							map[string]any{
								"id": "THR_resolved", "isResolved": true,
								"comments": map[string]any{"nodes": []any{map[string]any{"databaseId": 222}}},
							},
						},
					},
				},
			},
		},
	}
}

func TestBOOP437_MapWithoutCommentIDNeverQueriesGitHub(t *testing.T) {
	// The defect this ticket fixed: every findings batch landed with
	// posted_comment_id NULL (the runner never sent the field), so the
	// map filtered to an empty set and returned BEFORE the GraphQL
	// query — 0/3261 rows stamped, and nothing in the logs. The pin:
	// a batch without posted_comment_id must not even reach the stub.
	ctx := context.Background()
	st := openTestStore(t)
	runID := "boop-a-b-7-aaaaaaa"
	seedThreadMapFixtures(t, st, runID)
	path, line := "src/a.ts", 10
	rows := []store.Finding{{
		ID: "B1", Lens: "behavior", Severity: "blocking",
		Path: &path, Line: &line, Headline: "nil deref",
		Posted: true, // no PostedCommentID — the pre-fix runner shape
	}}
	if _, err := st.SeedPRFindingsForRun(ctx, runID, rows); err != nil {
		t.Fatalf("seed pr_findings: %v", err)
	}

	client, calls := newThreadStub(t, func(body string, w http.ResponseWriter) {
		t.Errorf("graphql queried for a batch with no posted_comment_id: %s", body)
	})
	h := newThreadMapHandler(t, st, client)
	h.maybeMapReviewThreads(ctx, runID, rows)

	if n := len(calls()); n != 0 {
		t.Errorf("graphql calls = %d, want 0", n)
	}
	identity := store.PRFindingIdentity(store.PRFindingFingerprint("behavior", path, 10, "nil deref"), "")
	row, err := st.GetPRFinding(ctx, "acme", "a", "b", 7, identity)
	if err != nil {
		t.Fatalf("get pr_finding: %v", err)
	}
	if row.GitHubThreadNodeID != "" {
		t.Errorf("node id = %q, want empty (nothing to join on)", row.GitHubThreadNodeID)
	}
}

func TestBOOP437_MapStampsThreadNodeIDFromCommentID(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	runID := "boop-a-b-7-bbbbbbb"
	seedThreadMapFixtures(t, st, runID)
	path, line := "src/a.ts", 10
	cidOpen, cidResolved := int64(111), int64(222)
	rows := []store.Finding{
		{
			ID: "B1", Lens: "behavior", Severity: "blocking",
			Path: &path, Line: &line, Headline: "nil deref",
			Posted: true, PostedCommentID: &cidOpen,
		},
		{
			ID: "F2", Lens: "behavior", Severity: "follow-up",
			Path: &path, Line: &line, Headline: "shadowed var",
			Posted: true, PostedCommentID: &cidResolved,
		},
	}
	if _, err := st.SeedPRFindingsForRun(ctx, runID, rows); err != nil {
		t.Fatalf("seed pr_findings: %v", err)
	}

	client, calls := newThreadStub(t, func(body string, w http.ResponseWriter) {
		if strings.Contains(body, "resolveReviewThread") {
			t.Errorf("the map pass must list threads, not resolve: %s", body)
		}
		_ = json.NewEncoder(w).Encode(threadListJSON())
	})
	h := newThreadMapHandler(t, st, client)
	h.maybeMapReviewThreads(ctx, runID, rows)

	if n := len(calls()); n != 1 {
		t.Errorf("graphql calls = %d, want 1 (one paginated listing)", n)
	}
	// The open thread's comment id stamps its node id.
	openID := store.PRFindingIdentity(store.PRFindingFingerprint("behavior", path, 10, "nil deref"), "")
	openRow, err := st.GetPRFinding(ctx, "acme", "a", "b", 7, openID)
	if err != nil {
		t.Fatalf("get pr_finding (open): %v", err)
	}
	if openRow.GitHubThreadNodeID != "THR_open" {
		t.Errorf("node id = %q, want THR_open", openRow.GitHubThreadNodeID)
	}
	// The resolved thread is skipped even though its comment id is
	// listed — resolving it again is not this run's business.
	resolvedID := store.PRFindingIdentity(store.PRFindingFingerprint("behavior", path, 10, "shadowed var"), "")
	resolvedRow, err := st.GetPRFinding(ctx, "acme", "a", "b", 7, resolvedID)
	if err != nil {
		t.Fatalf("get pr_finding (resolved): %v", err)
	}
	if resolvedRow.GitHubThreadNodeID != "" {
		t.Errorf("node id = %q, want empty (the thread is already resolved)", resolvedRow.GitHubThreadNodeID)
	}
}

func TestBOOP437_MapFindsThreadOnLaterPage(t *testing.T) {
	// The join must survive pagination: the matching databaseId lives
	// on page 2, and the runner half of the same join already has a
	// cross-page pin. A first-page-only implementation leaves this
	// row's node id empty even though GitHub listed the match.
	ctx := context.Background()
	st := openTestStore(t)
	runID := "boop-a-b-7-eeeeeee"
	seedThreadMapFixtures(t, st, runID)
	path, line := "src/a.ts", 10
	cid := int64(333)
	rows := []store.Finding{{
		ID: "B1", Lens: "behavior", Severity: "blocking",
		Path: &path, Line: &line, Headline: "nil deref",
		Posted: true, PostedCommentID: &cid,
	}}
	if _, err := st.SeedPRFindingsForRun(ctx, runID, rows); err != nil {
		t.Fatalf("seed pr_findings: %v", err)
	}

	client, calls := newThreadStub(t, func(body string, w http.ResponseWriter) {
		var req struct {
			Variables map[string]any `json:"variables"`
		}
		if err := json.Unmarshal([]byte(body), &req); err != nil {
			t.Errorf("listing body is not JSON: %v", err)
		}
		after, _ := req.Variables["after"].(string)
		if after == "page-2" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"repository": map[string]any{
						"pullRequest": map[string]any{
							"reviewThreads": map[string]any{
								"pageInfo": map[string]any{"hasNextPage": false, "endCursor": "page-2"},
								"nodes": []any{
									map[string]any{
										"id": "THR_page2", "isResolved": false,
										"comments": map[string]any{"nodes": []any{map[string]any{"databaseId": 333}}},
									},
								},
							},
						},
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
							"pageInfo": map[string]any{"hasNextPage": true, "endCursor": "page-2"},
							"nodes": []any{
								map[string]any{
									"id": "THR_page1", "isResolved": false,
									"comments": map[string]any{"nodes": []any{map[string]any{"databaseId": 111}}},
								},
							},
						},
					},
				},
			},
		})
	})
	h := newThreadMapHandler(t, st, client)
	h.maybeMapReviewThreads(ctx, runID, rows)

	if n := len(calls()); n != 2 {
		t.Errorf("graphql calls = %d, want 2 (two listing pages)", n)
	}
	identity := store.PRFindingIdentity(store.PRFindingFingerprint("behavior", path, 10, "nil deref"), "")
	row, err := st.GetPRFinding(ctx, "acme", "a", "b", 7, identity)
	if err != nil {
		t.Fatalf("get pr_finding: %v", err)
	}
	if row.GitHubThreadNodeID != "THR_page2" {
		t.Errorf("node id = %q, want THR_page2 (the match lives on page 2)", row.GitHubThreadNodeID)
	}
}

func TestBOOP437_ResolveSpendsCachedNodeID(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	runID := "boop-a-b-7-ccccccc"
	seedThreadMapFixtures(t, st, runID)
	path := "src/a.ts"
	fp := store.PRFindingFingerprint("behavior", path, 10, "nil deref")
	now := time.Now().UTC()
	if _, err := st.UpsertPRFinding(ctx, store.PRFinding{
		TenantID: "acme", Owner: "a", Repo: "b", PRNumber: 7,
		Fingerprint: fp, Lens: "behavior", Severity: "blocking",
		Path: path, Line: 10, Headline: "nil deref",
		State:          store.PRFindingOpen,
		FirstSeenRunID: runID, FirstSeenAt: now,
		LastSeenRunID: runID, LastSeenAt: now,
	}); err != nil {
		t.Fatalf("seed pr_finding: %v", err)
	}
	// Seed the two fields the resolve path reads exactly as production
	// does: the mapping caches the node id, and this run's transition
	// marks the row resolved. UpsertPRFinding deliberately does not
	// write either — a direct struct seed would leave the row looking
	// unmapped and never exercise the mutation. The comment id is the
	// sibling map test's cidOpen: threadListJSON's open thread lists
	// databaseId 111, so this fixture and the mapping half join on the
	// same value.
	cidOpen := int64(111)
	if err := st.SetPRFindingThreadNode(ctx, "acme", "a", "b", 7, fp, "THR_open", cidOpen); err != nil {
		t.Fatalf("seed thread node: %v", err)
	}
	if err := st.MarkPRFindingResolved(ctx, "acme", "a", "b", 7, fp, runID); err != nil {
		t.Fatalf("mark resolved: %v", err)
	}

	client, calls := newThreadStub(t, func(body string, w http.ResponseWriter) {
		var req struct {
			Query     string         `json:"query"`
			Variables map[string]any `json:"variables"`
		}
		if err := json.Unmarshal([]byte(body), &req); err != nil {
			t.Errorf("resolve body is not JSON: %v", err)
		}
		if !strings.Contains(req.Query, "resolveReviewThread") {
			t.Errorf("unexpected graphql operation: %s", req.Query)
		}
		if got, _ := req.Variables["thread"].(string); got != "THR_open" {
			t.Errorf("resolve thread id = %q, want the cached THR_open", got)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{
				"resolveReviewThread": map[string]any{
					"thread": map[string]any{"id": "THR_open", "isResolved": true},
				},
			},
		})
	})
	h := newThreadMapHandler(t, st, client)
	h.maybeResolveThreads(ctx, runID, []store.PriorFindingTransition{{
		FindingID: "B1", Fingerprint: fp, Status: store.PriorStatusFixed,
	}})

	if n := len(calls()); n != 1 {
		t.Errorf("graphql calls = %d, want 1 (the resolve mutation)", n)
	}
	row, err := st.GetPRFinding(ctx, "acme", "a", "b", 7, fp)
	if err != nil {
		t.Fatalf("get pr_finding: %v", err)
	}
	if row.GitHubResolvedAt.IsZero() {
		t.Error("github_resolved_at is zero; the successful resolve was not stamped")
	}
}

func TestBOOP437_ResolveWithoutNodeIDSkipsGitHub(t *testing.T) {
	// The WARN the production logs showed 15 times in 22 minutes: a
	// fixed verdict with no cached node id stays resolved internally
	// and never touches GitHub. The pins: no GraphQL call at all, and
	// the WARN fires — a silent skip is exactly how this defect hid.
	ctx := context.Background()
	st := openTestStore(t)
	runID := "boop-a-b-7-ddddddd"
	seedThreadMapFixtures(t, st, runID)
	path := "src/a.ts"
	fp := store.PRFindingFingerprint("behavior", path, 10, "nil deref")
	now := time.Now().UTC()
	if _, err := st.UpsertPRFinding(ctx, store.PRFinding{
		TenantID: "acme", Owner: "a", Repo: "b", PRNumber: 7,
		Fingerprint: fp, Lens: "behavior", Severity: "blocking",
		Path: path, Line: 10, Headline: "nil deref",
		State:          store.PRFindingOpen,
		FirstSeenRunID: runID, FirstSeenAt: now,
		LastSeenRunID: runID, LastSeenAt: now,
	}); err != nil {
		t.Fatalf("seed pr_finding: %v", err)
	}
	// Resolved by this run but never mapped — the pre-fix shape the WARN
	// names. The transition must land through the store method so the
	// resolve path reaches the node-id check rather than stopping at the
	// "another run resolved it" guard.
	if err := st.MarkPRFindingResolved(ctx, "acme", "a", "b", 7, fp, runID); err != nil {
		t.Fatalf("mark resolved: %v", err)
	}

	client, calls := newThreadStub(t, func(body string, w http.ResponseWriter) {
		t.Errorf("resolve attempted without a cached node id: %s", body)
	})
	var logs bytes.Buffer
	h := newThreadMapHandlerWithLog(t, st, client, &logs)
	h.maybeResolveThreads(ctx, runID, []store.PriorFindingTransition{{
		FindingID: "B1", Fingerprint: fp, Status: store.PriorStatusFixed,
	}})

	if n := len(calls()); n != 0 {
		t.Errorf("graphql calls = %d, want 0", n)
	}
	// The log is slog JSON: find the record by message and check its
	// level too, so a downgrade from WARN to INFO or DEBUG stays a
	// test failure — the message alone would let it pass. A wrong
	// level errors and keeps scanning (BOOP-437 O2): the resolve
	// invariants below must run on every path, not only the happy one.
	warnFound := false
	for _, rec := range slogRecords(t, logs.String()) {
		if rec.Msg != "review thread resolve: no cached node id" {
			continue
		}
		if rec.Level != "WARN" {
			t.Errorf("record level = %q, want WARN: the skip must stay loud", rec.Level)
			continue
		}
		warnFound = true
	}
	if !warnFound {
		t.Errorf("WARN not logged for the unmapped row; the skip would be silent again. log:\n%s", logs.String())
	}
	row, err := st.GetPRFinding(ctx, "acme", "a", "b", 7, fp)
	if err != nil {
		t.Fatalf("get pr_finding: %v", err)
	}
	if row.State != store.PRFindingResolved {
		t.Errorf("state = %q, want resolved (internal state is authoritative)", row.State)
	}
	if !row.GitHubResolvedAt.IsZero() {
		t.Error("github_resolved_at stamped without a GitHub call")
	}
}
