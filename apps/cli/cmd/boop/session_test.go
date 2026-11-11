package main

// BOOP-46: the session commands against a mocked receiver.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/michaelruelas/boop-cli/internal/session"
)

// newSessionFixture writes a valid session file into a temp
// dir, points BOOP_SESSION_FILE at it, and returns the
// path. The JWT value is opaque here — the mock receiver
// does not verify signatures; the receiver-side crypto is
// covered by the receiver's own auth tests.
func newSessionFixture(t *testing.T, tenant, role string) string {
	t.Helper()
	// Isolate the config file: config.Load/Write resolve
	// through XDG_CONFIG_HOME, and the default would be the
	// developer's real ~/.config/boop/config.json. The
	// session file gets its own temp path below.
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	path := filepath.Join(t.TempDir(), "session.json")
	s := &session.Session{
		JWT:       "test-session-jwt",
		TenantID:  tenant,
		Role:      role,
		IssuedAt:  time.Now().UTC().Format(time.RFC3339),
		ExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
	}
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatalf("marshal session: %v", err)
	}
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatalf("write session: %v", err)
	}
	t.Setenv("BOOP_SESSION_FILE", path)
	return path
}

func TestTenantList_MockReceiver(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/me/tenants" {
			http.NotFound(w, r)
			return
		}
		// The cookie is the auth surface; a missing one is a
		// contract break even against the mock.
		if c, err := r.Cookie("boop_session"); err != nil || c.Value != "test-session-jwt" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"tenants":[{"id":"acme","role":"admin"},{"id":"globex","role":"member"},{"id":"inhivetech","role":"member"}]}`)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "admin")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr, asJSON: true}
	if err := runMain(c, []string{"--json", "tenant", "list"}); err != nil {
		t.Fatalf("tenant list: %v (stderr: %s)", err, stderr.String())
	}
	var resp struct {
		Tenants []struct {
			Id   *string `json:"id"`
			Role *string `json:"role"`
		} `json:"tenants"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, stdout.String())
	}
	if len(resp.Tenants) != 3 {
		t.Fatalf("memberships = %d, want 3", len(resp.Tenants))
	}
	if *resp.Tenants[0].Id != "acme" || *resp.Tenants[0].Role != "admin" {
		t.Errorf("first membership = %+v, want acme/admin", resp.Tenants[0])
	}
	if *resp.Tenants[2].Id != "inhivetech" || *resp.Tenants[2].Role != "member" {
		t.Errorf("third membership = %+v, want inhivetech/member", resp.Tenants[2])
	}
}

func TestTenantUse_SwitchesActiveTenant(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"tenants":[{"id":"acme","role":"admin"},{"id":"globex","role":"member"}]}`)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	sessPath := newSessionFixture(t, "acme", "admin")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"tenant", "use", "globex"}); err != nil {
		t.Fatalf("tenant use: %v (stderr: %s)", err, stderr.String())
	}
	if !strings.Contains(stdout.String(), "globex") || !strings.Contains(stdout.String(), "member") {
		t.Errorf("confirmation = %q", stdout.String())
	}
	// The active tenant persisted next to the session file's
	// config (the config write follows the session's dir via
	// XDG; assert the session file itself still exists).
	if _, err := os.Stat(sessPath); err != nil {
		t.Fatalf("session file vanished: %v", err)
	}
}

func TestRunsList_MineSendsQueryParam(t *testing.T) {
	var gotQuery, gotTenantPath string
	var gotTenantHeader string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotQuery = r.URL.RawQuery
		gotTenantPath = r.URL.Path
		// BOOP-46 (D6): the tenant rides the path, NOT an
		// X-Tenant-Id header — assert the header is absent.
		gotTenantHeader = r.Header.Get("X-Tenant-Id")
		if c, err := r.Cookie("boop_session"); err != nil || c.Value != "test-session-jwt" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"runs":[{"id":"boop-acme-boop-1-aaaaaaa","owner":"qubitquilt","repo":"boop","pr_number":191,"commit_sha":"abc1234","review_number":1,"status":"succeeded","started_at":"2026-09-22T10:00:00Z","model":"claude-opus-4","input_tokens":10,"output_tokens":20,"total_tokens":30,"cost_usd":0.5,"step_count":3}]}`)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "admin")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"--json", "runs", "list", "--mine"}); err != nil {
		t.Fatalf("runs list: %v (stderr: %s)", err, stderr.String())
	}
	if gotTenantPath != "/api/tenants/acme/runs" {
		t.Errorf("path = %q, want /api/tenants/acme/runs", gotTenantPath)
	}
	if gotTenantHeader != "" {
		t.Errorf("X-Tenant-Id = %q, want empty (the tenant rides the path; D6)", gotTenantHeader)
	}
	if !strings.Contains(gotQuery, "mine=true") {
		t.Errorf("query = %q, want mine=true", gotQuery)
	}
	var resp struct {
		Runs []struct {
			Id     string `json:"id"`
			Status string `json:"status"`
		} `json:"runs"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, stdout.String())
	}
	if len(resp.Runs) != 1 || resp.Runs[0].Id != "boop-acme-boop-1-aaaaaaa" {
		t.Errorf("runs = %+v", resp.Runs)
	}
}

func TestPRsReview_ReturnsRunID(t *testing.T) {
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		fmt.Fprint(w, `{"run_id":"boop-acme-boop-191-beef123","status":"pending"}`)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "admin")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"--json", "prs", "review", "qubitquilt/boop#191"}); err != nil {
		t.Fatalf("prs review: %v (stderr: %s)", err, stderr.String())
	}
	if gotPath != "/api/tenants/acme/prs/qubitquilt/boop/191/review" {
		t.Errorf("path = %q", gotPath)
	}
	var resp struct {
		RunId string `json:"run_id"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, stdout.String())
	}
	if resp.RunId != "boop-acme-boop-191-beef123" {
		t.Errorf("run_id = %q", resp.RunId)
	}
}

func TestFeedbackPost_BodyShape(t *testing.T) {
	var gotBody map[string]any
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &gotBody)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		fmt.Fprint(w, `{"id":"fb-7","run_id":"boop-acme-boop-1-aaaaaaa","rating":2,"category":"noisy","submitted_by_user_id":4242,"tenant_id":"acme","created_at":"2026-09-22T10:00:00Z"}`)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "member")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"--json", "feedback", "post", "boop-acme-boop-1-aaaaaaa",
		"--rating", "2", "--category", "noisy", "--comment", "too long", "--finding", "3", "--finding", "9"}); err != nil {
		t.Fatalf("feedback post: %v (stderr: %s)", err, stderr.String())
	}
	if gotPath != "/api/tenants/acme/runs/boop-acme-boop-1-aaaaaaa/feedback" {
		t.Errorf("path = %q", gotPath)
	}
	if gotBody["rating"] != float64(2) {
		t.Errorf("rating = %v", gotBody["rating"])
	}
	if gotBody["category"] != "noisy" {
		t.Errorf("category = %v", gotBody["category"])
	}
	pks, ok := gotBody["finding_pks"].([]any)
	if !ok || len(pks) != 2 || pks[0] != float64(3) || pks[1] != float64(9) {
		t.Errorf("finding_pks = %v", gotBody["finding_pks"])
	}
}

// GH-958: a malformed --finding must be a usage error before any
// request reaches the receiver. The old fmt.Sscanf parse silently
// coerced "3x" to 3 and dropped "abc", which recorded feedback
// against the wrong finding or the whole run.
func TestFeedbackPost_RejectsMalformedFinding(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("receiver got %s %s; a malformed --finding must not send a request", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "member")

	for _, value := range []string{"abc", "3x", "0", "-1", "+3"} {
		t.Run(value, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			c := &cli{stdout: &stdout, stderr: &stderr}
			err := runMain(c, []string{"feedback", "post", "run-1",
				"--rating", "2", "--category", "noisy", "--finding", value})
			if err == nil {
				t.Fatalf("--finding %q must be a usage error", value)
			}
			if !strings.Contains(err.Error(), "--finding") || !strings.Contains(err.Error(), value) {
				t.Errorf("error = %v, want it to name --finding and %q", err, value)
			}
		})
	}
}

// GH-958: the valid path still sends a single-element finding_pks.
func TestFeedbackPost_SingleFinding(t *testing.T) {
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &gotBody)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		fmt.Fprint(w, `{"id":"fb-7","run_id":"run-1","rating":2,"category":"noisy","submitted_by_user_id":4242,"tenant_id":"acme","created_at":"2026-09-22T10:00:00Z"}`)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "member")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"--json", "feedback", "post", "run-1",
		"--rating", "2", "--category", "noisy", "--finding", "3"}); err != nil {
		t.Fatalf("feedback post: %v (stderr: %s)", err, stderr.String())
	}
	pks, ok := gotBody["finding_pks"].([]any)
	if !ok || len(pks) != 1 || pks[0] != float64(3) {
		t.Errorf("finding_pks = %v, want [3]", gotBody["finding_pks"])
	}
}

// GH-958: the PR number is parsed strictly too, so a stray suffix
// cannot silently select a different PR.
func TestParsePRRef_StrictNumber(t *testing.T) {
	owner, repo, number, err := parsePRRef("o/r#191")
	if err != nil || owner != "o" || repo != "r" || number != 191 {
		t.Fatalf("parsePRRef(o/r#191) = %q, %q, %d, %v; want o, r, 191, nil", owner, repo, number, err)
	}
	for _, tc := range []struct{ ref, reason string }{
		{"o/r#191x", "positive integer"},
		{"o/r#0", "positive integer"},
		{"o/r#-1", "positive integer"},
		{"o/r#+191", "positive integer"},
		{"o/r# 191", "contains whitespace"},
		{"o/r#191 ", "contains whitespace"},
		{"o /r#1", "contains whitespace"},
		{"o/r#", "missing number"},
		{"o/r191", "missing '#'"},
		{"o/r#1#2", "extra '#' in owner/repo"},
		{"o#191", "missing '/'"},
		{"o#x", "missing '/'"},
		{"o/#1", "missing repo"},
		{"o/r/x#1", "owner contains '/'"},
		{"/r#1", "missing owner"},
		{"#1", "missing owner"},
	} {
		owner, repo, number, err := parsePRRef(tc.ref)
		if err == nil ||
			!strings.Contains(err.Error(), "expected <owner>/<repo>#<number>") ||
			!strings.Contains(err.Error(), tc.reason) {
			t.Errorf("parsePRRef(%q) error = %v, want the PR-ref context and %q", tc.ref, err, tc.reason)
		}
		if owner != "" || repo != "" || number != 0 {
			t.Errorf("parsePRRef(%q) = %q, %q, %d on error; want zero values", tc.ref, owner, repo, number)
		}
	}
}

func TestRefusesDispatch_NoSession(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing-session.json")
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("BOOP_SESSION_FILE", path)
	t.Setenv("BOOP_API_URL", "http://localhost:1")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	err := runMain(c, []string{"runs", "list"})
	if err == nil {
		t.Fatal("runs list without a session must fail")
	}
	if !strings.Contains(err.Error(), "not logged in") {
		t.Errorf("err = %v, want the login hint", err)
	}
}

func TestRefusesDispatch_ExpiredSession(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.json")
	s := &session.Session{
		JWT:       "stale",
		TenantID:  "acme",
		Role:      "admin",
		ExpiresAt: time.Now().Add(-time.Minute).UTC().Format(time.RFC3339),
	}
	b, _ := json.Marshal(s)
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatalf("write session: %v", err)
	}
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("BOOP_SESSION_FILE", path)

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	err := runMain(c, []string{"runs", "list"})
	if err == nil {
		t.Fatal("runs list with an expired session must fail")
	}
	if !strings.Contains(err.Error(), "expired") {
		t.Errorf("err = %v, want the expiry message", err)
	}
}

func TestFailsClosed_NoActiveTenant(t *testing.T) {
	// A session whose tenant is empty + a config with no
	// tenant_id: commands that need a tenant fail closed.
	path := filepath.Join(t.TempDir(), "session.json")
	s := &session.Session{
		JWT:       "tok",
		Role:      "member",
		ExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
	}
	b, _ := json.Marshal(s)
	_ = os.WriteFile(path, b, 0o600)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("BOOP_SESSION_FILE", path)
	t.Setenv("BOOP_TENANT_ID", "")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	err := runMain(c, []string{"feedback", "post", "run-1", "--rating", "3", "--category", "other"})
	if err == nil {
		t.Fatal("feedback without an active tenant must fail closed")
	}
	if !strings.Contains(err.Error(), "no active tenant") {
		t.Errorf("err = %v, want the tenant hint", err)
	}
}

func TestMemberRefused_AdminOnlyCommand(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The mock must never see the PATCH: the CLI refuses
		// locally on a member session (289h).
		t.Errorf("receiver got %s %s; member session should be refused client-side", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "member")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	err := runMain(c, []string{"tenant", "config", "set", "retention", `{"days":30}`})
	if err == nil {
		t.Fatal("member session must be refused on the admin-only config mirror")
	}
	if !strings.Contains(err.Error(), "requires admin role") {
		t.Errorf("err = %v, want `boop: requires admin role`", err)
	}
}

func TestAuthLogin_LoopbackFlow(t *testing.T) {
	// The full loopback flow against the mock receiver: the
	// CLI starts its listener, we act as the browser by
	// hitting the receiver's login (capturing the cli query
	// set), then as the receiver by redirecting to the
	// loopback port with the code, then the CLI trades the
	// code at cli-callback.
	var mu = make(chan struct{}, 1)
	_ = mu
	type captured struct{ loginURL string }
	capturedCh := make(chan string, 4)
	codeSeen := make(chan string, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/auth/tenant/acme/login"):
			q := r.URL.Query()
			capturedCh <- q.Encode()
			// Act as the receiver's callback: 302 the
			// "browser" to the CLI's loopback listener.
			target := fmt.Sprintf("http://127.0.0.1:%s/callback?code=one-time-code&state=%s", q.Get("port"), q.Get("state"))
			client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
			resp, err := client.Get(target)
			if err == nil {
				resp.Body.Close()
			}
		case r.URL.Path == "/auth/tenant/acme/cli-callback":
			var body struct {
				Code  string `json:"code"`
				State string `json:"state"`
			}
			b, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(b, &body)
			codeSeen <- body.Code
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"session_jwt":"fresh-jwt","tenant_id":"acme","role":"admin","expires_at":"2026-09-23T10:00:00Z"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	sessPath := filepath.Join(t.TempDir(), "session.json")
	t.Setenv("BOOP_SESSION_FILE", sessPath)

	// Simulate the browser: the production openBrowser
	// shells out to `open`/`xdg-open`, which no-ops on CI
	// (no browser) — the mock receiver's login handler is
	// then never hit and the CLI would wait out its 5-minute
	// timeout. The override fetches the login URL directly.
	origOpener := browserOpener
	browserOpener = func(target string) error {
		go func() {
			client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
			resp, err := client.Get(target)
			if err == nil {
				resp.Body.Close()
			}
		}()
		return nil
	}
	t.Cleanup(func() { browserOpener = origOpener })

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"--json", "auth", "login", "acme"}); err != nil {
		t.Fatalf("auth login: %v (stderr: %s)", err, stderr.String())
	}

	// The login URL carried the loopback context.
	loginQ := <-capturedCh
	for _, want := range []string{"cli=1", "client_id=boop-cli", "port="} {
		if !strings.Contains(loginQ, want) {
			t.Errorf("login query missing %s: %q", want, loginQ)
		}
	}
	// The exchange code came back through the loopback.
	if got := <-codeSeen; got != "one-time-code" {
		t.Errorf("exchanged code = %q", got)
	}
	// The session persisted with the minted values.
	b, err := os.ReadFile(sessPath)
	if err != nil {
		t.Fatalf("read session: %v", err)
	}
	var s session.Session
	if err := json.Unmarshal(b, &s); err != nil {
		t.Fatalf("decode session: %v", err)
	}
	if s.JWT != "fresh-jwt" || s.TenantID != "acme" || s.Role != "admin" {
		t.Errorf("session = %+v", s)
	}
}

// --- BOOP-481: the fix-prompt commands ---

// The run-scope prompt: the right path, the include flag forwarded,
// and prompt TEXT only on stdout in the default mode — an agent pipes
// or captures it, so no header, no table, no trailing chatter.
func TestRunsPrompt_PrintsPromptText(t *testing.T) {
	var gotPath, gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		if c, err := r.Cookie("boop_session"); err != nil || c.Value != "test-session-jwt" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"run_id":"boop-acme-boop-7-aaaaaaa","owner":"acme","repo":"boop","pr_number":7,"head_sha":"aaaaaaa","include":"posted","findings":[],"counts":{"total":3,"included":1,"excluded":2},"prompt":"# Fix the Boop review findings on acme/boop#7\n","generated_at":"2026-11-03T12:00:00Z"}`)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "admin")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"runs", "prompt", "boop-acme-boop-7-aaaaaaa", "--include", "posted"}); err != nil {
		t.Fatalf("runs prompt: %v (stderr: %s)", err, stderr.String())
	}
	if gotPath != "/api/tenants/acme/runs/boop-acme-boop-7-aaaaaaa/fix-prompt" {
		t.Errorf("path = %q", gotPath)
	}
	if gotQuery != "include=posted" {
		t.Errorf("query = %q, want include=posted", gotQuery)
	}
	if got := stdout.String(); got != "# Fix the Boop review findings on acme/boop#7\n" {
		t.Errorf("stdout = %q, want the prompt text and nothing else", got)
	}
}

// Flags may lead the positional too — agents type them in either
// order.
func TestRunsPrompt_FlagsBeforePositional(t *testing.T) {
	var gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"run_id":"r","owner":"o","repo":"boop","pr_number":1,"head_sha":"a","include":"all","findings":[],"counts":{"total":0,"included":0,"excluded":0},"prompt":"p","generated_at":"2026-11-03T12:00:00Z"}`)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "admin")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"runs", "prompt", "--include", "all", "boop-acme-boop-1-aaaaaaa"}); err != nil {
		t.Fatalf("runs prompt: %v (stderr: %s)", err, stderr.String())
	}
	if gotQuery != "include=all" {
		t.Errorf("query = %q, want include=all", gotQuery)
	}
	if got := stdout.String(); got != "p" {
		t.Errorf("stdout = %q, want the prompt text", got)
	}
}

func TestRunsPrompt_JSONEnvelope(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"run_id":"r1","owner":"acme","repo":"boop","pr_number":7,"head_sha":"a","include":"actionable","findings":[{"pk":1,"id":"F-1","lens":"economy","severity":"blocking","headline":"h","rationale":"r","posted":true,"recorded_at":"2026-11-03T12:00:00Z"}],"counts":{"total":1,"included":1,"excluded":0},"prompt":"the prompt","generated_at":"2026-11-03T12:00:00Z"}`)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "admin")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"--json", "runs", "prompt", "r1"}); err != nil {
		t.Fatalf("runs prompt: %v (stderr: %s)", err, stderr.String())
	}
	var resp struct {
		RunID   string `json:"run_id"`
		Include string `json:"include"`
		Prompt  string `json:"prompt"`
		Counts  struct{ Total, Included, Excluded int }
	}
	if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, stdout.String())
	}
	if resp.RunID != "r1" || resp.Include != "actionable" || resp.Prompt != "the prompt" {
		t.Errorf("envelope = %+v", resp)
	}
}

func TestRunsPrompt_FlagValidation(t *testing.T) {
	newSessionFixture(t, "acme", "admin")
	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"runs", "prompt", "r1", "--include", "everything"}); err == nil {
		t.Fatal("expected a usage error for an unknown --include")
	} else if !strings.Contains(err.Error(), "actionable") {
		t.Errorf("error = %v, want the whitelist named", err)
	}
}

// The PR-scope prompt: the ref parses, state + severity ride the
// query, and the prompt text is the whole stdout.
func TestPRsPrompt_QueryAndText(t *testing.T) {
	var gotPath, gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"owner":"qubitquilt","repo":"boop","pr_number":191,"head_sha":"beef123","state":"open","severity":["blocking"],"findings":[],"counts":{"total":2,"included":1,"excluded":1},"prompt":"# Fix the Boop review findings on qubitquilt/boop#191\n","generated_at":"2026-11-03T12:00:00Z"}`)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "member")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"prs", "prompt", "qubitquilt/boop#191", "--severity", "blocking"}); err != nil {
		t.Fatalf("prs prompt: %v (stderr: %s)", err, stderr.String())
	}
	if gotPath != "/api/tenants/acme/prs/qubitquilt/boop/191/fix-prompt" {
		t.Errorf("path = %q", gotPath)
	}
	if gotQuery != "severity=blocking" {
		t.Errorf("query = %q, want severity=blocking (state rides the default)", gotQuery)
	}
	if got := stdout.String(); got != "# Fix the Boop review findings on qubitquilt/boop#191\n" {
		t.Errorf("stdout = %q, want the prompt text and nothing else", got)
	}
}

func TestPRsPrompt_FlagValidation(t *testing.T) {
	newSessionFixture(t, "acme", "member")
	t.Run("unknown severity is a usage error", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		c := &cli{stdout: &stdout, stderr: &stderr}
		if err := runMain(c, []string{"prs", "prompt", "qubitquilt/boop#191", "--severity", "blocking,bananas"}); err == nil {
			t.Fatal("expected a usage error for an unknown severity")
		} else if !strings.Contains(err.Error(), "bananas") {
			t.Errorf("error = %v, want the offender named", err)
		}
	})
	t.Run("unknown state is a usage error", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		c := &cli{stdout: &stdout, stderr: &stderr}
		if err := runMain(c, []string{"prs", "prompt", "qubitquilt/boop#191", "--state", "closed"}); err == nil {
			t.Fatal("expected a usage error for an unknown state")
		}
	})
}

// A 404 in the default mode reads like the other run commands'
// refusals, not like a raw JSON error dump.
func TestRunsPrompt_404HumanMessage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "unknown run", http.StatusNotFound)
	}))
	defer srv.Close()
	t.Setenv("BOOP_API_URL", srv.URL)
	newSessionFixture(t, "acme", "admin")

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"runs", "prompt", "boop-gone"}); err == nil {
		t.Fatal("expected the 404 to surface")
	} else if !strings.Contains(err.Error(), "not found on tenant") {
		t.Errorf("error = %v, want the friendly 404 line", err)
	}
}
