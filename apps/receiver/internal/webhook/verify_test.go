package webhook

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func TestVerifySignature(t *testing.T) {
	const secret = "It's a Secret to Everybody"
	const body = "Hello, World!"
	want := "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"
	if !verifySignature(want, []byte(body), secret) {
		t.Error("expected valid signature to pass")
	}
	if verifySignature("sha256=deadbeef", []byte(body), secret) {
		t.Error("expected invalid signature to fail")
	}
	if verifySignature("nosha256=deadbeef", []byte(body), secret) {
		t.Error("expected non-sha256 prefix to fail")
	}
}

func TestIsReviewableAction(t *testing.T) {
	// Product contract: Boop fires on the first open of a PR.
	// Subsequent pushes, reopens, and "ready for_review" transitions
	// are ignored — the author's intent is to update an in-flight
	// review, not start a new one. Re-runs after the initial open
	// go through the issue_comment path.
	for _, a := range []string{"opened"} {
		if !isReviewableAction(a) {
			t.Errorf("expected %q to be reviewable", a)
		}
	}
	for _, a := range []string{
		"reopened", "synchronize", "ready_for_review",
		"closed", "edited", "assigned", "labeled",
	} {
		if isReviewableAction(a) {
			t.Errorf("expected %q to NOT be reviewable", a)
		}
	}
}

func TestSynchronizeDeliveryIsAckedIgnored(t *testing.T) {
	// The predicate test (TestIsReviewableAction) guards the
	// isReviewableAction gate, but the original bug was that
	// synchronize never reached that gate — it was captured by its
	// own branch above it. This test proves the delivery-level
	// behaviour: a synchronize is acked ignored and creates no Job.
	owner := "qubitquilt"
	repo := "boop"
	number := 1402
	sha := "fe1a600d000000000000000000000000000000aa"

	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number,
		prHeadSHA: sha, prBaseRef: "main",
	})
	kube := fake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)

	body := pullRequestBody(t, owner, repo, number, sha, "main", "synchronize", nil)
	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-1402", 12345, "", []byte(body))

	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"status":"ignored"`) {
		t.Errorf("synchronize delivery was not acked ignored: %s", w.Body.String())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 0 {
		t.Errorf("synchronize delivery created %d Jobs, want 0", len(jobs.Items))
	}
}

func TestRequestsReview(t *testing.T) {
	cases := []struct {
		body   string
		expect bool
	}{
		// Bare mentions should NOT trigger — only an explicit request.
		{"@BoopPr hi", false},
		{"hey @booppr take a look", false},
		{"@BoopPr are you awake?", false},
		{"nothing here", false},
		{"", false},
		{"@BoopPr-bot review me", false}, // not a whole-token match
		{"@BoopPrbot review", false},     // adjacent alnum
		{"@BoopPr2 review", false},       // adjacent digit
		{"@booppr_bot review", false},    // adjacent underscore

		// Explicit review requests SHOULD trigger.
		{"@BoopPr review", true},
		{"@BoopPr, review", true},
		{"@BoopPr review please", true},
		{"@BoopPr please review", true},
		{"@BoopPr, please review", true},
		{"@BoopPr to review", true},
		{"@BoopPr can review", true},
		{"@BoopPr can you review this", true},
		{"@BoopPr could you review this", true},
		{"@BoopPr will you review", true},
		{"@BoopPr may you review", true},
		{"@BoopPr re-review", true},
		{"@BoopPr, re-review this", true},
		{"@BoopPr, can you re-review this", true},
		{"Multi line\n@BoopPr review\nthanks", true},
		{"@booppr REVIEW", true}, // case-insensitive
		{"hey @BoopPr please review", true},

		// References to "review" (not requests) must not trigger.
		{"@BoopPr look at this code review carefully", false},
		{"@BoopPr the prior review was great", false},
		{"@BoopPr I left a review on PR #1 yesterday", false},
		{"@BoopPr this needs another look first", false},
	}
	for _, c := range cases {
		got := requestsReview(c.body)
		if got != c.expect {
			t.Errorf("body=%q: got=%v want=%v", c.body, got, c.expect)
		}
	}
}
