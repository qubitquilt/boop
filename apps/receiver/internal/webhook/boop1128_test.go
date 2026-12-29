package webhook

// BOOP-1128: the delta anchor (PR_PREVIOUS_HEAD_SHA) must never point
// at the incoming head SHA, nor at a degraded summary. Both would make
// the runner review an empty or incomplete range and post a false
// all-clear (the 2026-10-11 recovery of #377).

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

const (
	boop1128HeadSHA = "d50aaf0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	boop1128PriorSHA = "1111111bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	boop1128NextSHA  = "2222222cccccccccccccccccccccccccccccccc"
)

func boop1128Summary(sha string) string {
	return "## Boop re-review #2\n\n**Confidence: medium** — no issues flagged.\n\n" +
		"<!-- boop-head-sha: " + sha + " -->"
}

func boop1128DegradedSummary(sha, reason string) string {
	return boop1128Summary(sha) + "\n<!-- boop-review-degraded: " + reason + " -->"
}

// boop1128CommentTrigger drives the @BoopPr review handler against a
// stubbed prior-comment list and returns the created Job's
// PR_PREVIOUS_HEAD_SHA env value.
func boop1128CommentTrigger(t *testing.T, headSHA string, commentBodies []string) string {
	t.Helper()
	ctx := context.Background()
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner:       "acme",
		prRepo:        "boop",
		prNumber:      7,
		prHeadSHA:     headSHA,
		prBaseRef:     "main",
		senderLogin:   "alice",
		commentBodies: commentBodies,
		commentID:     7001,
	})
	kube := fake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)
	st := openTestStore(t)
	upsertSeedTenantForHooks(t, st, "acme")
	h.store = st

	body := issueCommentBody(t, "acme", "boop", 7, "alice", "@BoopPr review")
	w := httptest.NewRecorder()
	h.handleIssueComment(ctx, w, "delivery-boop-1128", 12345, "acme", []byte(body))
	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}
	jobs, err := kube.BatchV1().Jobs("dev-tools").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1", len(jobs.Items))
	}
	env := map[string]string{}
	for _, e := range jobs.Items[0].Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	return env["PR_PREVIOUS_HEAD_SHA"]
}

func TestBOOP1128_CommentTriggerAnchorSkipRules(t *testing.T) {
	legacyDegraded := strings.Replace(
		boop1128Summary(boop1128PriorSHA),
		"**Confidence: medium** — no issues flagged.",
		"The multi-expert review could not run to completion. The dispatched experts failed before producing findings. This is not an approval.",
		1,
	)
	cases := []struct {
		name        string
		headSHA     string
		comments    []string
		wantPrevSHA string
	}{
		{
			name:        "same-SHA re-review after a complete summary reviews full",
			headSHA:     boop1128HeadSHA,
			comments:    []string{boop1128Summary(boop1128HeadSHA)},
			wantPrevSHA: "",
		},
		{
			name:        "different-SHA complete summary still anchors the delta",
			headSHA:     boop1128NextSHA,
			comments:    []string{boop1128Summary(boop1128HeadSHA)},
			wantPrevSHA: boop1128HeadSHA,
		},
		{
			name:        "degraded marker on the same SHA cannot anchor",
			headSHA:     boop1128HeadSHA,
			comments:    []string{boop1128DegradedSummary(boop1128HeadSHA, "2 failed experts")},
			wantPrevSHA: "",
		},
		{
			name:        "push after a degraded review does not fall back to an older anchor",
			headSHA:     boop1128NextSHA,
			comments:    []string{boop1128Summary(boop1128PriorSHA), boop1128DegradedSummary(boop1128HeadSHA, "2 failed experts")},
			wantPrevSHA: "",
		},
		{
			name:        "legacy degraded template without the marker cannot anchor",
			headSHA:     boop1128NextSHA,
			comments:    []string{legacyDegraded},
			wantPrevSHA: "",
		},
		{
			name:        "a complete summary after a degraded one can anchor a later push",
			headSHA:     boop1128NextSHA,
			comments:    []string{boop1128DegradedSummary(boop1128PriorSHA, "experts failed"), boop1128Summary(boop1128HeadSHA)},
			wantPrevSHA: boop1128HeadSHA,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			prevSHA := boop1128CommentTrigger(t, tc.headSHA, tc.comments)
			if prevSHA != tc.wantPrevSHA {
				t.Errorf("PR_PREVIOUS_HEAD_SHA = %q, want %q", prevSHA, tc.wantPrevSHA)
			}
		})
	}
}
