package webhook

// BOOP-162: the synchronize carve-out for the auto-fix push. Every
// non-opened pull_request action stays acked-ignored EXCEPT a
// synchronize that is both bot-authored and carrying the
// `Auto-fix: boop` trailer — the fix stage's own push, which is the
// automatic re-review's trigger. Two independent checks gate it;
// either failing (and any commit-fetch error) fails closed to
// today's acked-ignore.

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	boopgithub "github.com/michaelruelas/boop-receiver/internal/github"
	"github.com/michaelruelas/boop-receiver/internal/store"
	"github.com/michaelruelas/boop-receiver/internal/store/storetest"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

// autofixGHStub answers the routes the carve-out pipeline needs:
// app info, the installation token, the head-commit fetch (message +
// committer, configurable per test), and the prior-review comment
// listing computeReviewNumber reads. Every request path is recorded
// so a test can prove how many commit fetches ran.
type autofixGHStub struct {
	commitMessage  string
	committerLogin string
	commitErr      bool
	paths          []string
}

func (s *autofixGHStub) RoundTrip(req *http.Request) (*http.Response, error) {
	s.paths = append(s.paths, req.Method+" "+req.URL.Path)
	switch {
	case req.URL.Path == "/app":
		return jsonResp(200, `{"slug":"booppr"}`), nil
	case strings.HasSuffix(req.URL.Path, "/access_tokens"):
		return jsonResp(200, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
	case strings.HasPrefix(req.URL.Path, "/repos/acme/boop/commits/"):
		if s.commitErr {
			return jsonResp(500, `{"message":"boom"}`), nil
		}
		return jsonResp(200, fmt.Sprintf(`{
			"sha": "fe1a600d000000000000000000000000000000aa",
			"commit": {"message": %q},
			"committer": {"login": %q}
		}`, s.commitMessage, s.committerLogin)), nil
	case req.URL.Path == "/repos/acme/boop/issues/7/comments":
		return jsonResp(200, `[]`), nil
	}
	return jsonResp(404, `{"message":"not found: `+req.URL.Path+`"}`), nil
}

func newAutofixFixture(t *testing.T, stub *autofixGHStub) *Handler {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	endpoints, err := boopgithub.FromBase("http://github.test")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	mgr := boopgithub.NewManager(boopgithub.AppConfig{
		AppID:      1,
		PrivateKey: priv,
		Endpoints:  endpoints,
		HTTPClient: &http.Client{Transport: stub},
	})
	// newHandlerWithKubeAndGH pins BotLogin = "booppr[bot]" — the
	// bot identity every check here matches against.
	return newHandlerWithKubeAndGH(t, fake.NewSimpleClientset(), mgr)
}

// synchronizeBody is a pull_request payload with an explicit sender,
// which pullRequestBody (the shared helper) does not carry.
func synchronizeBody(t *testing.T, sender string) string {
	t.Helper()
	return fmt.Sprintf(`{
		"action": "synchronize",
		"number": 7,
		"installation": {"id": 12345},
		"pull_request": {
			"number": 7,
			"head": {"sha": "fe1a600d000000000000000000000000000000aa"},
			"base": {"ref": "main"}
		},
		"sender": {"login": %q},
		"repository": {"owner": {"login": "acme"}, "name": "boop"}
	}`, sender)
}

// assertNormalAttribution pins that the push was reviewed as an
// ordinary push, not through the auto-fix carve-out.
func assertNormalAttribution(t *testing.T, h *Handler) {
	t.Helper()
	kube := h.kube.(*fake.Clientset)
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil || len(jobs.Items) == 0 {
		t.Fatalf("list jobs: %v (items=%d)", err, len(jobs.Items))
	}
	for _, j := range jobs.Items {
		if got := jobEnvValue(j, "BOOP_SENDER_LOGIN"); got == autoFixTriggerCopy {
			t.Errorf("job %s has the auto-fix attribution %q; the push was not a carve-out", j.Name, got)
		}
	}
}

func jobsCreated(t *testing.T, h *Handler) int {
	t.Helper()
	kube := h.kube.(*fake.Clientset)
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	return len(jobs.Items)
}

func TestBOOP413_BotTrailerSynchronizeSubmitsTheReReview(t *testing.T) {
	stub := &autofixGHStub{
		commitMessage:  "fix: apply Boop review fixes (O1)\n\n- O1: note\n\nAuto-fix: boop\nGenerated with BoopPr\n",
		committerLogin: "booppr[bot]",
	}
	h := newAutofixFixture(t, stub)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-1", 12345, "", []byte(synchronizeBody(t, "booppr[bot]")))
	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	if n := jobsCreated(t, h); n != 1 {
		t.Fatalf("expected exactly 1 Job submitted, got %d", n)
	}
	// The trailer match is the second check — exactly one commit
	// fetch per carve-out candidate.
	fetches := 0
	for _, p := range stub.paths {
		if strings.Contains(p, "/commits/") {
			fetches++
		}
	}
	if fetches != 1 {
		t.Errorf("expected exactly 1 commit fetch, got %d", fetches)
	}
	// The re-review's status-thread attribution is the one receiver
	// copy string, and the prs row's triggered_by is the bot (no
	// user triggered it).
	kube := h.kube.(*fake.Clientset)
	jobs, _ := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if got := jobEnvValue(jobs.Items[0], "BOOP_SENDER_LOGIN"); got != autoFixTriggerCopy {
		t.Errorf("BOOP_SENDER_LOGIN = %q, want %q", got, autoFixTriggerCopy)
	}
}

func TestBOOP413_CommitterFallbackTriggersWithoutSenderMatch(t *testing.T) {
	// Sender attribution for App-driven pushes must still be verified
	// against a real event — until then the commit's committer
	// account is the fallback bot-authorship check. A sender that is
	// NOT the bot still triggers when the commit itself is the bot's.
	stub := &autofixGHStub{
		commitMessage:  "fix: apply Boop review fixes (O1)\n\nAuto-fix: boop\n",
		committerLogin: "booppr[bot]",
	}
	h := newAutofixFixture(t, stub)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-1", 12345, "", []byte(synchronizeBody(t, "alice")))
	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	if n := jobsCreated(t, h); n != 1 {
		t.Fatalf("expected exactly 1 Job submitted, got %d", n)
	}
}

// newSynchronizeReviewFixture is the BOOP-303 shape: a store-backed
// handler whose installation resolves to a tenant, so an ordinary push
// can submit a review. BOOP-413's four "stays ignored" cases below used
// to assert the pre-303 behavior; the carve-out now decides only whether
// the push is an auto-fix re-review, not whether any review runs.
func newSynchronizeReviewFixture(t *testing.T, stub *autofixGHStub) *Handler {
	t.Helper()
	h := newAutofixFixture(t, stub)
	h.store = storetest.Open(t)
	h.cfg.OpenRouterModel = "test-model"
	installID := int64(12345)
	if _, err := h.store.UpsertTenant(context.Background(), store.Tenant{
		ID:                 "acme",
		DisplayName:        "Acme",
		Plan:               store.PlanSolo,
		GitHubAppID:        &installID,
		DailyReviewLimit:   100,
		MonthlyReviewLimit: 100,
		StorageQuotaGB:     5,
	}); err != nil {
		t.Fatalf("seed tenant: %v", err)
	}
	return h
}

func TestBOOP413_AuthorSynchronizeIsAReviewNotAnAutoFix(t *testing.T) {
	stub := &autofixGHStub{
		commitMessage:  "wip: the author's own push\n",
		committerLogin: "alice",
	}
	h := newSynchronizeReviewFixture(t, stub)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-1", 12345, "", []byte(synchronizeBody(t, "alice")))
	if w.Code != 202 || !strings.Contains(w.Body.String(), `"status":"accepted"`) {
		t.Fatalf("status = %d, body = %s; want a 202 accepted review", w.Code, w.Body.String())
	}
	if n := jobsCreated(t, h); n != 1 {
		t.Fatalf("an author push is a review; got %d Jobs", n)
	}
	assertNormalAttribution(t, h)
}

func TestBOOP413_BotPushWithoutTrailerIsAReviewNotAnAutoFix(t *testing.T) {
	stub := &autofixGHStub{
		commitMessage:  "feat: the bot pushed something else\n",
		committerLogin: "booppr[bot]",
	}
	h := newSynchronizeReviewFixture(t, stub)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-1", 12345, "", []byte(synchronizeBody(t, "booppr[bot]")))
	if w.Code != 202 || !strings.Contains(w.Body.String(), `"status":"accepted"`) {
		t.Fatalf("status = %d, body = %s; want a 202 accepted review", w.Code, w.Body.String())
	}
	if n := jobsCreated(t, h); n != 1 {
		t.Fatalf("a bot push without the trailer is still a review; got %d Jobs", n)
	}
	// The review's attribution is the sender, not the auto-fix copy:
	// the trailer is what selects the carve-out, not bot authorship.
	kube := h.kube.(*fake.Clientset)
	jobs, _ := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if got := jobEnvValue(jobs.Items[0], "BOOP_SENDER_LOGIN"); got == autoFixTriggerCopy {
		t.Errorf("BOOP_SENDER_LOGIN = %q, want a normal sender attribution", got)
	}
}

func TestBOOP413_ProseTrailerMentionIsAReviewNotAnAutoFix(t *testing.T) {
	// The trailer is a whole line. A prose mention inside a sentence
	// is not the wire format; the push is an ordinary review.
	stub := &autofixGHStub{
		commitMessage:  "docs: see the Auto-fix: boop section for details\n",
		committerLogin: "booppr[bot]",
	}
	h := newSynchronizeReviewFixture(t, stub)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-1", 12345, "", []byte(synchronizeBody(t, "booppr[bot]")))
	if w.Code != 202 || !strings.Contains(w.Body.String(), `"status":"accepted"`) {
		t.Fatalf("status = %d, body = %s; want a 202 accepted review", w.Code, w.Body.String())
	}
	if n := jobsCreated(t, h); n != 1 {
		t.Fatalf("a prose mention is an ordinary review; got %d Jobs", n)
	}
	assertNormalAttribution(t, h)
}

func TestBOOP413_CommitFetchErrorFallsBackToANormalReview(t *testing.T) {
	// The carve-out fails closed: an unreadable commit is not the
	// auto-fix push. BOOP-303 then treats it as an ordinary push, so
	// the commit is still reviewed.
	stub := &autofixGHStub{commitErr: true}
	h := newSynchronizeReviewFixture(t, stub)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-1", 12345, "", []byte(synchronizeBody(t, "booppr[bot]")))
	if w.Code != 202 || !strings.Contains(w.Body.String(), `"status":"accepted"`) {
		t.Fatalf("status = %d, body = %s; want a 202 accepted review", w.Code, w.Body.String())
	}
	if n := jobsCreated(t, h); n != 1 {
		t.Fatalf("an unreadable commit is still reviewed; got %d Jobs", n)
	}
	assertNormalAttribution(t, h)
}

func TestBOOP413_RedeliverySubmitsExactlyOneJob(t *testing.T) {
	// The exit criterion's dedupe half: the fix push's synchronize
	// rides the same claimJobSlot/delivery-dedup machinery every
	// review rides — a redelivered delivery must not schedule a
	// second Job.
	stub := &autofixGHStub{
		commitMessage:  "fix: apply Boop review fixes (O1)\n\nAuto-fix: boop\n",
		committerLogin: "booppr[bot]",
	}
	h := newAutofixFixture(t, stub)
	body := []byte(synchronizeBody(t, "booppr[bot]"))
	for _, delivery := range []string{"delivery-1", "delivery-1", "delivery-1"} {
		w := httptest.NewRecorder()
		h.handlePullRequest(context.Background(), w, delivery, 12345, "", body)
		if w.Code != 202 {
			t.Fatalf("delivery %s: status = %d, want 202", delivery, w.Code)
		}
	}
	if n := jobsCreated(t, h); n != 1 {
		t.Fatalf("redeliveries must not schedule a second Job; got %d", n)
	}
}

func TestBOOP413_TrailerRegexIsLineExact(t *testing.T) {
	// Unit pin on the regex itself: the accept/reject vocabulary is
	// EXACTLY the runner matcher's (hasAutoFixTrailer,
	// apps/runner/src/lib/autofix.ts). The variant list below is the
	// mirrored fixture — keep the two lists identical, or a tolerated
	// variant re-reviews without the depth skip and burns a fix pass
	// (review F1 on the wave PR).
	cases := []struct {
		in   string
		want bool
	}{
		{"Auto-fix: boop\n", true},                                  // canonical
		{"AUTO-FIX: BOOP\n", true},                                  // case-insensitive
		{"  \tAuto-fix: boop  \t\n", true},                          // outer space/tab
		{"fix: x\n\nAuto-fix: boop\nGenerated with BoopPr\n", true}, // in a real commit
		{"auto-fix:  boop\n", false},                                // inner whitespace (the F1 drift case)
		{"auto-fix:boop\n", false},                                  // no space
		{"Auto-fix: boopish\n", false},                              // longer line
		{"see Auto-fix: boop for details\n", false},                 // prose mention
		{"Auto-fixed: boop\n", false},                               // different verb
		{" Auto-fix: boop \n", false},                               // unicode outer space — the boundary is [ \t] on both sides
		{"", false},
	}
	for _, c := range cases {
		if got := autoFixTrailerRe.MatchString(c.in); got != c.want {
			t.Errorf("autoFixTrailerRe.MatchString(%q) = %v, want %v", c.in, got, c.want)
		}
	}
}
