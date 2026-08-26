package webhook

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

// recordingRoundTripper is a minimal http.RoundTripper that routes
// every GitHub call to a function the test supplies and records the
// (method, path) of every call in the order it arrives. It is
// swapped into Manager via Manager.SetHTTPClient so the production
// Manager + Client both route through it without standing up a real
// HTTP server.
type recordingRoundTripper struct {
	mu      sync.Mutex
	calls   []recordedCall
	handler func(req *http.Request) (*http.Response, error)
}

type recordedCall struct {
	Method string
	Path   string
}

func (r *recordingRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	r.mu.Lock()
	r.calls = append(r.calls, recordedCall{Method: req.Method, Path: req.URL.Path})
	r.mu.Unlock()
	return r.handler(req)
}

func (r *recordingRoundTripper) snapshot() []recordedCall {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]recordedCall, len(r.calls))
	copy(out, r.calls)
	return out
}

// jsonResp builds an http.Response with the given body and status.
func jsonResp(status int, body string) *http.Response {
	return &http.Response{
		StatusCode: status,
		Body:       io.NopCloser(strings.NewReader(body)),
		Header:     http.Header{"Content-Type": []string{"application/json"}},
	}
}

// newRecordingHandler returns an http.RoundTripper that handles the
// routes the receiver needs: app-info, app-installations token, PR
// fetch, prior-review comments list, and reaction add. The PR /
// sender fields are baked into the closure so the test can drive
// the handler with the right fixtures.
type recordingOpts struct {
	prOwner      string
	prRepo       string
	prNumber     int
	prHeadSHA    string
	prBaseRef    string
	senderLogin  string // for issue_comment AppBotLogin / sender matching
	priorReviews int
	commentID    int64
}

func newRecordingHandler(opts recordingOpts) *recordingRoundTripper {
	r := &recordingRoundTripper{}
	r.handler = func(req *http.Request) (*http.Response, error) {
		switch {
		case req.URL.Path == "/app":
			return jsonResp(200, `{"slug":"booppr"}`), nil
		case req.URL.Path == fmt.Sprintf("/app/installations/%d/access_tokens", 12345):
			return jsonResp(200, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
		case req.URL.Path == fmt.Sprintf("/repos/%s/%s/pulls/%d", opts.prOwner, opts.prRepo, opts.prNumber):
			return jsonResp(200, fmt.Sprintf(`{
				"number": %d,
				"head": {"sha": %q},
				"base": {"ref": %q}
			}`, opts.prNumber, opts.prHeadSHA, opts.prBaseRef)), nil
		case req.URL.Path == fmt.Sprintf("/repos/%s/%s/issues/%d/comments", opts.prOwner, opts.prRepo, opts.prNumber):
			return jsonResp(200, `[]`), nil
		case strings.HasPrefix(req.URL.Path, fmt.Sprintf("/repos/%s/%s/issues/comments/", opts.prOwner, opts.prRepo)) && strings.HasSuffix(req.URL.Path, "/reactions"):
			return jsonResp(200, `{"id":1,"content":"eyes"}`), nil
		}
		// Default: 404 so unexpected calls surface.
		return jsonResp(404, `{"message":"not found: `+req.URL.Path+`"}`), nil
	}
	return r
}

func newRecordingHandlerForTest(t *testing.T, opts recordingOpts) (*recordingRoundTripper, *boopgithub.Manager) {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	rt := newRecordingHandler(opts)
	mgr := boopgithub.NewManager(boopgithub.AppConfig{AppID: 1, PrivateKey: priv})
	mgr.SetBaseHTTPForTest(&http.Client{Transport: rt})
	// The recordingRoundTripper routes on URL path only; the
	// host is irrelevant. Point AppBotLogin at a benign
	// localhost so the /app hit lands on our handler.
	// Save the package-level appInfoURL so other tests (and
	// the background poller) keep their original endpoint
	// after this test returns.
	orig := boopgithub.AppInfoURLForTest()
	boopgithub.SetAppInfoURLForTest("http://test/app")
	t.Cleanup(func() { boopgithub.SetAppInfoURLForTest(orig) })
	return rt, mgr
}

func newHandlerWithKubeAndGH(t *testing.T, kube *fake.Clientset, mgr *boopgithub.Manager) *Handler {
	t.Helper()
	return &Handler{
		cfg: Config{
			TargetNamespace: "dev-tools",
			JobImage:        "ghcr.io/qubitquilt/boop-runner:dev",
			BotLogin:        "booppr[bot]",
		},
		kube:    kube,
		ghClient: mgr,
		logger:  slog.New(slog.NewJSONHandler(io.Discard, nil)),
		dedup:   newDeliveryDedup(4096),
		limiter: nil,
	}
}

// --- QUB-99: pull_request path ----------------------------------------

func TestHandlePullRequest_NoStatusCommentFromReceiver_PinsQUB99(t *testing.T) {
	const (
		owner  = "qubitquilt"
		repo   = "boop"
		number = 99
		sha    = "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	)
	rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number, prHeadSHA: sha, prBaseRef: "main",
	})
	kube := fake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)

	body := pullRequestBody(t, owner, repo, number, sha, "main", "opened", nil)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-1", 12345, []byte(body))

	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	// Exactly one K8s Job.
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("expected exactly 1 Job, got %d", len(jobs.Items))
	}
	// The Job's BOOP_STATUS_COMMENT_ID is 0 (the runner creates it).
	if got := jobEnvValue(jobs.Items[0], "BOOP_STATUS_COMMENT_ID"); got != "0" {
		t.Errorf("BOOP_STATUS_COMMENT_ID = %q, want 0 (runner creates initial)", got)
	}
	// QUB-99 invariant: the receiver MUST NOT call PostIssueComment
	// on the pull_request path. The runner is the only one that
	// posts a status comment, so any POST to /repos/.../comments
	// (without /reactions) is an orphan.
	for _, c := range rt.snapshot() {
		if c.Method == "POST" && strings.Contains(c.Path, "/issues/"+itoaForTest(number)+"/comments") && !strings.Contains(c.Path, "/reactions") {
			t.Errorf("receiver called POST %q; QUB-99: only the runner posts a status comment", c.Path)
		}
	}
}

// --- QUB-99: issue_comment path ---------------------------------------

func TestHandleIssueComment_ReactionAfterCreateJob_PinsQUB99(t *testing.T) {
	const (
		owner  = "qubitquilt"
		repo   = "boop"
		number = 100
		sha    = "20cd521abcdef0123456789abcdef0123456789"
		by     = "alice"
	)
	rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number, prHeadSHA: sha, prBaseRef: "main",
		senderLogin: by, commentID: 5153677875,
	})
	kube := fake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)

	body := issueCommentBody(t, owner, repo, number, by, "@BoopPr review")
	w := httptest.NewRecorder()
	h.handleIssueComment(context.Background(), w, "delivery-1", 12345, []byte(body))

	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("expected exactly 1 Job, got %d", len(jobs.Items))
	}
	if got := jobEnvValue(jobs.Items[0], "BOOP_STATUS_COMMENT_ID"); got != "0" {
		t.Errorf("BOOP_STATUS_COMMENT_ID = %q, want 0 (runner creates initial)", got)
	}
	if got := jobEnvValue(jobs.Items[0], "BOOP_SENDER_LOGIN"); got != by {
		t.Errorf("BOOP_SENDER_LOGIN = %q, want %q", got, by)
	}

	// QUB-99 invariant: PostIssueComment is NEVER called on the
	// happy path; AddCommentReaction is called exactly once.
	reactionCalls := 0
	statusPosts := 0
	for _, c := range rt.snapshot() {
		if c.Method == "POST" && strings.Contains(c.Path, "/reactions") {
			reactionCalls++
		}
		if c.Method == "POST" && strings.Contains(c.Path, "/issues/"+itoaForTest(number)+"/comments") && !strings.Contains(c.Path, "/reactions") {
			statusPosts++
		}
	}
	if reactionCalls != 1 {
		t.Errorf("AddCommentReaction called %d times, want 1", reactionCalls)
	}
	if statusPosts != 0 {
		t.Errorf("PostIssueComment called %d times; QUB-99 forbids it on the happy path", statusPosts)
	}
}

// --- QUB-99: failure path ---------------------------------------------

func TestHandleIssueComment_NoReactionWhenCreateJobFails_PinsQUB99(t *testing.T) {
	const (
		owner  = "qubitquilt"
		repo   = "boop"
		number = 101
		sha    = "30cd521abcdef0123456789abcdef0123456789"
		by     = "bob"
	)
	rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number, prHeadSHA: sha, prBaseRef: "main",
		senderLogin: by, commentID: 5153677875,
	})
	kube := fake.NewSimpleClientset()
	// Force createJob to fail with a 500-shape error.
	kube.PrependReactor("create", "jobs", func(_ ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("simulated kube outage")
	})
	h := newHandlerWithKubeAndGH(t, kube, mgr)

	body := issueCommentBody(t, owner, repo, number, by, "@BoopPr review")
	w := httptest.NewRecorder()
	h.handleIssueComment(context.Background(), w, "delivery-1", 12345, []byte(body))

	if w.Code != 500 {
		t.Fatalf("status = %d, want 500; body = %s", w.Code, w.Body.String())
	}
	// The 👀 reaction must NOT have been called: without a Job
	// there is no runner to follow up.
	for _, c := range rt.snapshot() {
		if c.Method == "POST" && strings.Contains(c.Path, "/reactions") {
			t.Errorf("AddCommentReaction at %q despite createJob failure; orphan reaction", c.Path)
		}
	}
}

// --- QUB-99: redelivery after a process death -------------------------
//
// Simulates a GitHub 5xx-driven redelivery after the receiver
// process was killed between createJob and the reaction. The
// dedup table (delivery-dedup) is the only thing that protects
// the second delivery from double-submitting. With dedup ON the
// second delivery is a no-op (no second K8s Job, no second
// reaction, no second status comment); with dedup OFF the
// second delivery would post a SECOND status comment, which is
// the orphan this issue is meant to delete.
//
// We do not exercise the postStatus path here because the
// receiver no longer posts a status comment at all (the runner
// does). The redelivery simulation is therefore focused on the
// receiver's contribution: dedup + K8s Job dedup (via
// claimJobSlot) prevent double-runs. A redelivery that lands
// after the original Job is "active" returns "duplicate" and
// makes no GitHub calls.
//
// The redelivery test goes through HandleWebhook (not
// handleIssueComment directly) so the dedup table — which lives
// in HandleWebhook — actually short-circuits the second
// delivery. To bypass the HMAC verification we set WebhookSecret
// to a known value and sign the body with that secret.
func TestHandleIssueComment_RedeliveryAfterProcessDeath_NoOrphanComments_PinsQUB99(t *testing.T) {
	const (
		owner  = "qubitquilt"
		repo   = "boop"
		number = 102
		sha    = "40cd521abcdef0123456789abcdef0123456789"
		by     = "carol"
		secret = "test-webhook-secret"
	)
	rt, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number, prHeadSHA: sha, prBaseRef: "main",
		senderLogin: by, commentID: 5153677875,
	})
	kube := fake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	h.cfg.WebhookSecret = secret

	body := issueCommentBody(t, owner, repo, number, by, "@BoopPr review")
	const delivery = "delivery-redeliver"

	// First delivery — happy path.
	w1 := httptest.NewRecorder()
	r1 := signedWebhookRequest(t, "issue_comment", body, delivery, secret, "12345")
	h.HandleWebhook(w1, r1)
	if w1.Code != 202 {
		t.Fatalf("first delivery: status = %d, want 202; body = %s", w1.Code, w1.Body.String())
	}
	firstCallCount := len(rt.snapshot())
	if jobCount(t, kube) != 1 {
		t.Fatalf("first delivery: jobs = %d, want 1", jobCount(t, kube))
	}
	if firstCallCount == 0 {
		t.Fatal("first delivery: no calls recorded; fixture broken")
	}

	// Second delivery — same X-GitHub-Delivery header (a
	// redelivery, not a fresh event). The dedup table inside
	// HandleWebhook short-circuits the second delivery BEFORE
	// the per-event handler can do any work, so no extra
	// GitHub calls land on the recording server.
	w2 := httptest.NewRecorder()
	r2 := signedWebhookRequest(t, "issue_comment", body, delivery, secret, "12345")
	h.HandleWebhook(w2, r2)
	if w2.Code != 202 {
		t.Fatalf("redelivery: status = %d, want 202; body = %s", w2.Code, w2.Body.String())
	}
	if got := jobCount(t, kube); got != 1 {
		t.Errorf("redelivery: jobs = %d, want 1 (no second Job)", got)
	}
	if got := len(rt.snapshot()); got != firstCallCount {
		t.Errorf("redelivery: extra API calls recorded = %d, want 0", got-firstCallCount)
	}
}

// signedWebhookRequest builds a real *http.Request that the
// receiver's HMAC verification will accept. Reuses the body for
// both the request body and the signature, so HandleWebhook
// processes the same payload the test would have passed
// directly to handleIssueComment.
func signedWebhookRequest(t *testing.T, event, body, delivery, secret, installID string) *http.Request {
	t.Helper()
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(body))
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	req := httptest.NewRequest("POST", "/webhook", strings.NewReader(body))
	req.Header.Set("X-GitHub-Event", event)
	req.Header.Set("X-GitHub-Delivery", delivery)
	req.Header.Set("X-GitHub-Installation-ID", installID)
	req.Header.Set("X-Hub-Signature-256", sig)
	return req
}

// --- helpers ------------------------------------------------------------

func jobCount(t *testing.T, kube *fake.Clientset) int {
	t.Helper()
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	return len(jobs.Items)
}

func pullRequestBody(t *testing.T, owner, repo string, number int, sha, baseRef, action string, labels []string) string {
	t.Helper()
	labelJSON := "["
	for i, l := range labels {
		if i > 0 {
			labelJSON += ","
		}
		labelJSON += fmt.Sprintf(`{"name":%q}`, l)
	}
	labelJSON += "]"
	// Note: GitHub's pull_request event puts `number` at the TOP
	// level of the payload, not inside `pull_request`. The
	// receiver's parsePullRequest reads it via
	// `pr.GetNumber()` against the *github.PullRequestEvent
	// struct, which mirrors that schema.
	return fmt.Sprintf(`{
		"action": %q,
		"number": %d,
		"installation": {"id": 12345},
		"pull_request": {
			"number": %d,
			"head": {"sha": %q},
			"base": {"ref": %q},
			"labels": %s
		},
		"repository": {
			"owner": {"login": %q},
			"name": %q
		}
	}`, action, number, number, sha, baseRef, labelJSON, owner, repo)
}

func issueCommentBody(t *testing.T, owner, repo string, number int, sender, body string) string {
	t.Helper()
	return fmt.Sprintf(`{
		"action": "created",
		"installation": {"id": 12345},
		"issue": {
			"number": %d,
			"pull_request": {"url": "https://api.github.com/.../pulls/%d"}
		},
		"comment": {
			"id": 5153677875,
			"body": %q
		},
		"sender": {"login": %q},
		"repository": {
			"owner": {"login": %q},
			"name": %q
		}
	}`, number, number, body, sender, owner, repo)
}

func jobEnvValue(job batchv1.Job, name string) string {
	for _, c := range job.Spec.Template.Spec.Containers {
		for _, e := range c.Env {
			if e.Name == name {
				return e.Value
			}
		}
	}
	return ""
}

func itoaForTest(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

// json import is referenced via Unmarshal in some fixtures; keep the
// import alive so the file builds when fixtures are added.
var _ = json.Marshal

// --- H1: fork-PR gate --------------------------------------------------
//
// The fork gate short-circuits handlePullRequest when
// pull_request.head.repo.fork is true. The Job must NOT be
// created. The receiver's ack is the "ignored" shape so
// GitHub does not retry. The issue_comment path is the
// intentional bypass — a maintainer can still trigger a
// review on a fork PR via @BoopPr review, which exercises
// the handleIssueComment branch (covered below).

// pullRequestBodyWithFork is the variant of pullRequestBody
// that includes pull_request.head.repo.fork = true. The
// receiver's parsePullRequest reads it into prMeta.HeadRepoFork.
func pullRequestBodyWithFork(t *testing.T, owner, repo string, number int, sha, baseRef, action string, fork bool) string {
	t.Helper()
	return fmt.Sprintf(`{
		"action": %q,
		"number": %d,
		"installation": {"id": 12345},
		"pull_request": {
			"number": %d,
			"head": {
				"sha": %q,
				"repo": {"fork": %t}
			},
			"base": {"ref": %q},
			"labels": []
		},
		"repository": {
			"owner": {"login": %q},
			"name": %q
		}
	}`, action, number, number, sha, fork, baseRef, owner, repo)
}

func TestHandlePullRequest_ForkPR_DroppedWithoutJob(t *testing.T) {
	const (
		owner  = "attacker"
		repo   = "cluster_atsh6u5m_1787480346"
		number = 1
		sha    = "9e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	)
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number, prHeadSHA: sha, prBaseRef: "main",
	})
	kube := fake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)

	body := pullRequestBodyWithFork(t, owner, repo, number, sha, "main", "opened", true)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-fork", 12345, []byte(body))

	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "ignored") {
		t.Errorf("ack = %q, want ignored (fork dropped without Job)", w.Body.String())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("fork PR scheduled %d Jobs, want 0", len(jobs.Items))
	}
}

func TestHandlePullRequest_NonForkPR_StillCreatesJob(t *testing.T) {
	const (
		owner  = "qubitquilt"
		repo   = "boop"
		number = 18
		sha    = "8e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	)
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number, prHeadSHA: sha, prBaseRef: "main",
	})
	kube := fake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)

	body := pullRequestBodyWithFork(t, owner, repo, number, sha, "main", "opened", false)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-firstparty", 12345, []byte(body))

	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Errorf("first-party PR scheduled %d Jobs, want 1", len(jobs.Items))
	}
}

// TestParsePullRequest_HeadRepoFork covers the boundary that
// the gate relies on: a missing or null pull_request.head.repo
// must default to "not a fork" so a malformed payload does not
// silently bypass the gate. The same default applies to a
// payload that omits the fork field entirely (older GitHub
// payloads do not carry it).
func TestParsePullRequest_HeadRepoFork(t *testing.T) {
	cases := []struct {
		name string
		body string
		want bool
	}{
		{
			name: "fork true",
			body: pullRequestBodyWithFork(t, "a", "b", 1, "0123456789abcdef0123456789abcdef01234567", "main", "opened", true),
			want: true,
		},
		{
			name: "fork false",
			body: pullRequestBodyWithFork(t, "a", "b", 1, "0123456789abcdef0123456789abcdef01234567", "main", "opened", false),
			want: false,
		},
		{
			name: "fork field absent",
			body: pullRequestBody(t, "a", "b", 1, "0123456789abcdef0123456789abcdef01234567", "main", "opened", nil),
			want: false,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			meta, err := parsePullRequest([]byte(c.body))
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			if meta.HeadRepoFork != c.want {
				t.Errorf("HeadRepoFork = %v, want %v", meta.HeadRepoFork, c.want)
			}
		})
	}
}

// --- H2: per-installation rate cap ------------------------------------
//
// The handler reads runs_per_hour from the installations row
// and counts runs in the rolling hour. The cap drops the
// webhook before claimJobSlot. On the issue_comment path it
// posts a friendly PR comment so the user knows why nothing
// happened; on the pull_request path it just acks "ignored".

// newTestHandlerWithStoreAndKubeGHRate mirrors
// newTestHandlerWithStoreAndKube (in rerun_test.go) but also
// wires the recording GitHub manager so the issue_comment
// path can post a friendly reply. It returns the
// *recordingRoundTripper alongside the handler so rate-limit
// tests can snapshot the GitHub calls the manager made.
func newTestHandlerWithStoreAndKubeGHRate(t *testing.T, opts recordingOpts) (*Handler, *recordingRoundTripper, *fake.Clientset) {
	t.Helper()
	rt, mgr := newRecordingHandlerForTest(t, opts)
	path := filepath.Join(t.TempDir(), "boop.db")
	s, err := store.Open(path)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: "boop-config", Namespace: "dev-tools"},
		Data:       map[string]string{"JOB_IMAGE": "ghcr.io/qubitquilt/boop-runner@sha256:test"},
	}
	kube := fake.NewSimpleClientset(cm)
	h := &Handler{
		cfg: Config{
			TargetNamespace:      "dev-tools",
			JobImage:             "ghcr.io/qubitquilt/boop-runner@sha256:test",
			BotLogin:             "booppr[bot]",
			RunnerToken:          "test-runner-token",
			OpenRouterSDKDefault: "1",
			OpenRouterModel:      "test-model",
		},
		kube:     kube,
		ghClient: mgr,
		logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		dedup:    newDeliveryDedup(4096),
		store:    s,
	}
	return h, rt, kube
}

func TestHandlePullRequest_RateLimited_NoJobNoComment(t *testing.T) {
	const (
		owner  = "qubitquilt"
		repo   = "boop"
		number = 200
		sha    = "5e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	)
	h, rt, kube := newTestHandlerWithStoreAndKubeGHRate(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number, prHeadSHA: sha, prBaseRef: "main",
	})

	// Seed the install with a 0/hr cap (operator opted out)
	// then bump it down to 2 so we can saturate it cheaply.
	ctx := context.Background()
	if err := h.store.UpsertInstallations(ctx, []store.Installation{
		{ID: 12345, AccountLogin: owner, AccountType: "User", FetchedAt: time.Now().UTC()},
	}); err != nil {
		t.Fatalf("seed install: %v", err)
	}
	if err := h.store.SetInstallationRateLimit(ctx, 12345, 2); err != nil {
		t.Fatalf("set cap: %v", err)
	}
	// Two prior runs in the last hour — fills the cap.
	prior := time.Now().UTC().Add(-10 * time.Minute)
	for i, sha7 := range []string{"aaaaaaaa", "bbbbbbbb"} {
		full := sha7 + "f15f6ba1a542b5cbf68d7dc8d887de82"
		_, err := h.store.UpsertRun(ctx, store.Run{
			ID: fmt.Sprintf("boop-%s-%s-%d-%s", owner, repo, i+1, sha7),
			Owner: owner, Repo: repo, PRNumber: i + 1, CommitSHA: full, BaseRef: "main",
			ReviewNumber: 1, Reason: "pull_request.opened", InstallationID: 12345,
			Status: store.StatusSucceeded, StartedAt: prior,
		})
		if err != nil {
			t.Fatalf("seed run %d: %v", i+1, err)
		}
	}

	// Now hit the pull_request path. The cap is 2; two prior
	// runs already count, so this delivery is dropped.
	body := pullRequestBody(t, owner, repo, number, sha, "main", "opened", nil)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-rate-limited", 12345, []byte(body))

	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "ignored") {
		t.Errorf("ack = %q, want ignored (rate-limited)", w.Body.String())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("rate-limited delivery scheduled %d Jobs, want 0", len(jobs.Items))
	}
	// The PR must NOT get a status comment on the pull_request
	// path (QUB-99 invariant) — and a rate-limit reply is also
	// not appropriate (the user did not ask for this review).
	commentPosts := 0
	for _, c := range rt.snapshot() {
		if c.Method == "POST" && strings.Contains(c.Path, "/issues/"+itoaForTest(number)+"/comments") && !strings.Contains(c.Path, "/reactions") {
			commentPosts++
		}
	}
	if commentPosts != 0 {
		t.Errorf("pull_request rate-limited path posted %d comments, want 0 (PR-only)", commentPosts)
	}
}

func TestHandleIssueComment_RateLimited_PostsReply(t *testing.T) {
	const (
		owner  = "qubitquilt"
		repo   = "boop"
		number = 201
		sha    = "6e895631f15f6ba1a542b5cbf68d7dc8d887de82"
		by     = "alice"
	)
	h, rt, kube := newTestHandlerWithStoreAndKubeGHRate(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number, prHeadSHA: sha, prBaseRef: "main",
		senderLogin: by, commentID: 5153677875,
	})

	ctx := context.Background()
	if err := h.store.UpsertInstallations(ctx, []store.Installation{
		{ID: 12345, AccountLogin: owner, AccountType: "User", FetchedAt: time.Now().UTC()},
	}); err != nil {
		t.Fatalf("seed install: %v", err)
	}
	if err := h.store.SetInstallationRateLimit(ctx, 12345, 1); err != nil {
		t.Fatalf("set cap: %v", err)
	}
	// One prior run fills the cap of 1.
	prior := time.Now().UTC().Add(-5 * time.Minute)
	if _, err := h.store.UpsertRun(ctx, store.Run{
		ID: fmt.Sprintf("boop-%s-%s-1-aaaaaaaa", owner, repo),
		Owner: owner, Repo: repo, PRNumber: 1, CommitSHA: "aaaaaaaaf15f6ba1a542b5cbf68d7dc8d887de82",
		BaseRef: "main", ReviewNumber: 1, Reason: "pull_request.opened", InstallationID: 12345,
		Status: store.StatusRunning, StartedAt: prior,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	body := issueCommentBody(t, owner, repo, number, by, "@BoopPr review")
	w := httptest.NewRecorder()
	h.handleIssueComment(context.Background(), w, "delivery-rate-limited-issue-comment", 12345, []byte(body))

	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "ignored") {
		t.Errorf("ack = %q, want ignored", w.Body.String())
	}
	// No Job must be created.
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("rate-limited issue_comment scheduled %d Jobs, want 0", len(jobs.Items))
	}
	// The receiver must post the friendly rate-limit reply
	// so the user knows why nothing happened.
	replyPosts := 0
	for _, c := range rt.snapshot() {
		if c.Method == "POST" && strings.Contains(c.Path, "/issues/"+itoaForTest(number)+"/comments") && !strings.Contains(c.Path, "/reactions") {
			replyPosts++
		}
	}
	if replyPosts != 1 {
		t.Errorf("issue_comment rate-limited path posted %d comments, want 1 (the friendly reply)", replyPosts)
	}
}

func TestHandleIssueComment_UnderCap_StillCreatesJob(t *testing.T) {
	const (
		owner  = "qubitquilt"
		repo   = "boop"
		number = 202
		sha    = "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"
		by     = "alice"
	)
	h, rt, kube := newTestHandlerWithStoreAndKubeGHRate(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number, prHeadSHA: sha, prBaseRef: "main",
		senderLogin: by, commentID: 5153677875,
	})

	ctx := context.Background()
	if err := h.store.UpsertInstallations(ctx, []store.Installation{
		{ID: 12345, AccountLogin: owner, AccountType: "User", FetchedAt: time.Now().UTC()},
	}); err != nil {
		t.Fatalf("seed install: %v", err)
	}
	if err := h.store.SetInstallationRateLimit(ctx, 12345, 50); err != nil {
		t.Fatalf("set cap: %v", err)
	}

	body := issueCommentBody(t, owner, repo, number, by, "@BoopPr review")
	w := httptest.NewRecorder()
	h.handleIssueComment(context.Background(), w, "delivery-under-cap", 12345, []byte(body))

	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Errorf("under-cap issue_comment scheduled %d Jobs, want 1", len(jobs.Items))
	}
	// No rate-limit reply on the happy path.
	replyPosts := 0
	for _, c := range rt.snapshot() {
		if c.Method == "POST" && strings.Contains(c.Path, "/issues/"+itoaForTest(number)+"/comments") && !strings.Contains(c.Path, "/reactions") {
			replyPosts++
		}
	}
	if replyPosts != 0 {
		t.Errorf("under-cap path posted %d comments, want 0 (no rate-limit reply on happy path)", replyPosts)
	}
}

// strconvItoa was a local int-to-string helper used by the
// GitHub-call-path assertions. Replaced by itoaForTest (above)
// and removed.
//
// (Removed; kept the comment as a tombstone so a future reader
//  who greps for `strconvItoa` sees why it's gone.)
