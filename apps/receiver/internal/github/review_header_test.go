package github

import "testing"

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
}
