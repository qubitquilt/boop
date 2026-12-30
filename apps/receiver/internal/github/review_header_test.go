package github

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
)

// Headers the runner is expected to emit. Mirrored by
// apps/runner/src/review-header.test.mjs — change both if you change the format.
func TestReviewSummaryHeader(t *testing.T) {
	cases := []struct {
		n    int
		want string
	}{
		{0, "## Boop review"},
		{1, "## Boop review"},
		{2, "## Boop re-review #2"},
		{3, "## Boop re-review #3"},
		{10, "## Boop re-review #10"},
	}
	for _, c := range cases {
		if got := ReviewSummaryHeader(c.n); got != c.want {
			t.Errorf("ReviewSummaryHeader(%d) = %q, want %q", c.n, got, c.want)
		}
	}
}

func TestIsBoopReviewSummary(t *testing.T) {
	cases := []struct {
		body   string
		expect bool
	}{
		// Exact headers the runner posts today.
		{ReviewSummaryHeader(1) + "\n\nbody", true},
		{ReviewSummaryHeader(2) + "\n\nbody", true},
		{ReviewSummaryHeader(10) + "\n\nbody", true},
		// Historical / tolerant forms still counted as prior reviews.
		{"## 🐾 Boop's re-review\n\nold form without number", true},
		{"##  🐾  Boop's review\n\nextra spaces", true},
		// Non-summaries must not count (status threads, quotes, wrong level).
		{"🐾 **Boop's on the case!** (re-review #2)", false},
		{"> ## 🐾 Boop's review\n\nquoted", false},
		{"# 🐾 Boop's review", false},
		{"## 🐾 Boop’s review", false}, // curly apostrophe
		{"random comment", false},
		{"", false},
	}
	for _, c := range cases {
		if got := IsBoopReviewSummary(c.body); got != c.expect {
			t.Errorf("IsBoopReviewSummary(%q): got=%v want=%v", c.body, got, c.expect)
		}
	}
}

// BOOP-162: the auto-fix wave's fix summary and skip comment must be
// invisible to the prior-review machinery — not counted as reviews,
// never taken as the head-SHA anchor — so the auto re-review's
// PR_PREVIOUS_HEAD_SHA resolves to the original review's sha and its
// delta is exactly the fix diff. The runner-side half of this
// contract is asserted in apps/runner/src/lib/autofix_ship.test.ts
// (the comment builder refuses to emit a marker at all).
func TestFixCommentsAreNotBoopReviewSummaries(t *testing.T) {
	cases := []string{
		"## 🐾 Boop applied 2 fixes\n\nCommit `abc123` pushed to `patch-1`.\n\n| Finding | Location | What changed |\n|---|---|---|\n| O1 | src/util.ts:12 | use the helper |",
		"## 🐾 Boop applied 1 fix\n\nCommit `abc123` pushed to `patch-1`.",
		"## 🐾 Boop skipped the auto-fix\n\nThe branch moved while the fixer worked, so the push did not land. `@BoopPr review` restarts the chain.",
	}
	for _, body := range cases {
		if got := IsBoopReviewSummary(body); got {
			t.Errorf("IsBoopReviewSummary matched a fix comment:\n%s", body)
		}
		if sha := extractPriorReviewSHA(body); sha != "" {
			t.Errorf("extractPriorReviewSHA returned %q for a fix comment; it must carry no head-sha marker", sha)
		}
	}
}

func TestExtractPriorReviewSHA(t *testing.T) {
	const fullSHA = "87bcc09abcdef0123456789abcdef0123456789" // 40 hex chars
	// Full 40-char SHA (what the runner emits today).
	body := ReviewSummaryHeader(2) + "\n\nbody\n\n" +
		"<sub>Posted by BoopPr · PR `87bcc09` · review #2 · good boy powered</sub>\n" +
		"<!-- boop-head-sha: " + fullSHA + " -->"
	if got := extractPriorReviewSHA(body); got != fullSHA {
		t.Errorf("full-SHA extract = %q, want %q", got, fullSHA)
	}
	// Full 64-char SHA-256 (SHA-256 git repositories, #1448).
	const sha256Full = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	bodySHA256 := ReviewSummaryHeader(2) + "\n\nbody\n\n" +
		"<!-- boop-head-sha: " + sha256Full + " -->"
	if got := extractPriorReviewSHA(bodySHA256); got != sha256Full {
		t.Errorf("SHA-256 extract = %q, want %q", got, sha256Full)
	}
	// 65-char SHA must be rejected.
	if got := extractPriorReviewSHA("## Boop review\n\n<!-- boop-head-sha: " + sha256Full + "a -->"); got != "" {
		t.Errorf("65-char marker extract = %q, want empty", got)
	}
	// Short (7-char) SHA still extracts — older clients may emit this.
	bodyShort := "## 🐾 Boop's review\n\nbody\n<!-- boop-head-sha: 87bcc09 -->"
	if got := extractPriorReviewSHA(bodyShort); got != "87bcc09" {
		t.Errorf("short-SHA extract = %q, want 87bcc09", got)
	}
	// No marker present — older summaries, before the marker existed.
	if got := extractPriorReviewSHA("## 🐾 Boop's review\n\nno marker here"); got != "" {
		t.Errorf("absent-marker extract = %q, want empty", got)
	}
	// Malformed marker (non-hex chars between the colons).
	if got := extractPriorReviewSHA("## 🐾 Boop's review\n\n<!-- boop-head-sha: not-a-sha -->"); got != "" {
		t.Errorf("malformed-marker extract = %q, want empty", got)
	}
	// BOOP-1128: a degraded summary carries boop-head-sha too, but it
	// must never anchor the next review's delta.
	degraded := ReviewSummaryHeader(2) + "\n\nbody\n\n" +
		"<!-- boop-head-sha: " + fullSHA + " -->\n" +
		RenderDegradedMarker("2 failed experts")
	if got := extractPriorReviewSHA(degraded); got != "" {
		t.Errorf("degraded-marker extract = %q, want empty", got)
	}
	// Legacy summaries on disk without the marker: the placeholder
	// template body still identifies an incomplete review.
	legacy := ReviewSummaryHeader(1) + "\n\n" +
		"The multi-expert review could not run to completion. The dispatched experts failed before producing findings. This is not an approval.\n\n" +
		"<!-- boop-head-sha: " + fullSHA + " -->"
	if got := extractPriorReviewSHA(legacy); got != "" {
		t.Errorf("legacy degraded template extract = %q, want empty", got)
	}
}

// BOOP-1128: RenderDegradedMarker is the Go-side fixture for the marker
// the runner emits with renderDegradedMarker
// (apps/runner/src/lib/github/markers.ts). Pin the sanitizer's escape
// guard, dash-run collapse, and incomplete default so the wire string
// stays byte-identical on both sides.
func TestRenderDegradedMarker(t *testing.T) {
	cases := []struct {
		name   string
		reason string
		want   string
	}{
		{
			name:   "plain prose",
			reason: "2 failed experts",
			want:   "<!-- boop-review-degraded: 2 failed experts -->",
		},
		{
			name:   "escape guard and dash runs",
			reason: "2 failed experts\n--> ---> ----",
			want:   "<!-- boop-review-degraded: 2 failed experts - -  - -  - - -->",
		},
		{
			name:   "dash run alone",
			reason: "---",
			want:   "<!-- boop-review-degraded: - - -->",
		},
		{
			name:   "empty reason defaults to incomplete",
			reason: "",
			want:   "<!-- boop-review-degraded: incomplete -->",
		},
		{
			name:   "whitespace-only reason defaults to incomplete",
			reason: " \r\n ",
			want:   "<!-- boop-review-degraded: incomplete -->",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := RenderDegradedMarker(c.reason); got != c.want {
				t.Errorf("RenderDegradedMarker(%q) = %q, want %q", c.reason, got, c.want)
			}
		})
	}
}

// BOOP-1128: CountPriorReviews keeps counting every prior summary for
// #N numbering, but applies both anchor skip rules to the SHA it
// returns for PR_PREVIOUS_HEAD_SHA.
func TestCountPriorReviewsAnchorRules(t *testing.T) {
	const (
		shaA = "aaaaaaa111111111111111111111111111111111"
		shaB = "bbbbbbb222222222222222222222222222222222"
		shaC = "ccccccc333333333333333333333333333333333"
	)
	complete := func(sha string) string {
		return ReviewSummaryHeader(2) + "\n\nbody\n<!-- boop-head-sha: " + sha + " -->"
	}
	degraded := func(sha, reason string) string {
		return complete(sha) + "\n" + RenderDegradedMarker(reason)
	}
	legacyDegraded := ReviewSummaryHeader(1) + "\n\nThe multi-expert review could not run to completion. This is not an approval.\n<!-- boop-head-sha: " + shaA + " -->"

	cases := []struct {
		name      string
		comments  []string
		headSHA   string
		wantCount int
		wantSHA   string
	}{
		{
			name:      "complete summary on a different SHA anchors",
			comments:  []string{complete(shaA)},
			headSHA:   shaB,
			wantCount: 1,
			wantSHA:   shaA,
		},
		{
			name:      "same-SHA complete summary still counts but leaves anchor empty",
			comments:  []string{complete(shaA)},
			headSHA:   shaA,
			wantCount: 1,
			wantSHA:   "",
		},
		{
			name:      "degraded marker still counts but cannot anchor",
			comments:  []string{complete(shaA), degraded(shaB, "2 failed experts")},
			headSHA:   shaC,
			wantCount: 2,
			wantSHA:   "",
		},
		{
			name:      "legacy degraded template still counts but cannot anchor",
			comments:  []string{legacyDegraded},
			headSHA:   shaB,
			wantCount: 1,
			wantSHA:   "",
		},
		{
			name:      "complete summary after a degraded one anchors again",
			comments:  []string{degraded(shaA, "failed"), complete(shaB)},
			headSHA:   shaC,
			wantCount: 2,
			wantSHA:   shaB,
		},
		{
			name:      "NoHeadSHAFilter opt-out leaves the anchor untouched",
			comments:  []string{complete(shaA)},
			headSHA:   NoHeadSHAFilter,
			wantCount: 1,
			wantSHA:   shaA,
		},
		{
			// Known limitation of the newest-only guard: a PR reviewed
			// at A -> B -> A still anchors on B on the second A.
			name:      "known limitation: A -> B -> A returns B",
			comments:  []string{complete(shaA), complete(shaB)},
			headSHA:   shaA,
			wantCount: 2,
			wantSHA:   shaB,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			bodies := make([]map[string]string, 0, len(tc.comments))
			for _, body := range tc.comments {
				bodies = append(bodies, map[string]string{"body": body})
			}
			commentJSON, err := json.Marshal(bodies)
			if err != nil {
				t.Fatalf("marshal comments: %v", err)
			}
			mgr := newTestManagerWithTransport(t, "http://github.test", roundTripFunc(func(r *http.Request) (*http.Response, error) {
				switch {
				case r.Method == http.MethodPost && r.URL.Path == "/app/installations/42/access_tokens":
					return testJSONResponse(http.StatusOK, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
				case r.Method == http.MethodGet && r.URL.Path == "/repos/acme/boop/issues/7/comments":
					return testJSONResponse(http.StatusOK, string(commentJSON)), nil
				default:
					return testJSONResponse(http.StatusNotFound, `{"message":"not found"}`), nil
				}
			}))
			client := mgr.ClientFor(42)
			count, sha, err := client.CountPriorReviews(context.Background(), "acme", "boop", 7, tc.headSHA)
			if err != nil {
				t.Fatalf("CountPriorReviews: %v", err)
			}
			if count != tc.wantCount {
				t.Errorf("count = %d, want %d", count, tc.wantCount)
			}
			if sha != tc.wantSHA {
				t.Errorf("anchor SHA = %q, want %q", sha, tc.wantSHA)
			}
		})
	}
}
