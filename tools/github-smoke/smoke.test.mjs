import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateAssertions,
  isDegradedSummary,
  missingClassicScopes,
  nightlyMarker,
  nightlyTitle,
  parseChecklistPassed,
  parseInlinePostedCount,
  parseRunId,
} from "./smoke.mjs";

const HEAD = "90627ab05f71f761631a96a1bdd8101166f24f91";
const RUN_ID = "boop-review-qubitquilt-boop-88ca44e946";

function statusComment({ inlineCount = 1, head = HEAD } = {}) {
  return {
    user: { login: "booppr[bot]" },
    body: [
      `**Reviewing \`${head.slice(0, 7)}\`** (review)`,
      "",
      "<!-- boop-checklist -->",
      "### Progress",
      "",
      `- [x] Prepare the repository — commit ${head.slice(0, 7)}`,
      "- [x] Write the review — high confidence",
      "- [x] Post the review summary",
      `- [x] Post inline findings — ${inlineCount} posted`,
      "<!-- /boop-checklist -->",
      `<!-- boop-state: {"passed":["handshake","fetch","summary","inlines","fix","cleanup"]} -->`,
    ].join("\n"),
  };
}

function summaryComment(body = "## Boop review\n\nA real narrative summary.") {
  return {
    user: { login: "booppr[bot]" },
    body: [
      body,
      "",
      `- run \`${RUN_ID}\``,
      `<sub>Posted by BoopPr · [PR \`${HEAD.slice(0, 7)}\`]</sub>`,
      `<!-- boop-head-sha: ${HEAD} -->`,
      `<!-- boop-review-id: ${RUN_ID} -->`,
    ].join("\n"),
  };
}

function inlineComment() {
  return { user: { login: "booppr[bot]" }, body: "![F1] eval on user input", path: "smoke-target.js" };
}

function happyInput() {
  return {
    headSha: HEAD,
    issueComments: [statusComment(), summaryComment()],
    reviewComments: [inlineComment()],
  };
}

function assertion(result, id) {
  return result.assertions.find((a) => a.id === id);
}

test("happy path: all six assertions pass and the run id is parsed from the footer", () => {
  const result = evaluateAssertions(happyInput());
  assert.equal(result.allPass, true);
  assert.equal(result.runId, RUN_ID);
  assert.equal(result.degraded, false);
});

test("summary footer head SHA mismatch fails summary-lands", () => {
  const input = happyInput();
  input.issueComments = [
    statusComment(),
    summaryComment().user.login === "booppr[bot]"
      ? { ...summaryComment(), body: summaryComment().body.replace(HEAD, "a".repeat(40)) }
      : null,
  ];
  const result = evaluateAssertions(input);
  assert.equal(assertion(result, "summary-lands").pass, false);
  assert.equal(result.allPass, false);
});

test("no bot surfaces yet: job/summary/status/inline assertions fail, nothing throws", () => {
  const result = evaluateAssertions({ headSha: HEAD, issueComments: [], reviewComments: [] });
  assert.equal(result.allPass, false);
  assert.equal(result.runId, null);
  for (const id of ["job-completes", "summary-lands", "not-degraded", "status-comment", "inline-comment"]) {
    assert.equal(assertion(result, id).pass, false, id);
  }
});

test("status comment for a stale head fails status-comment", () => {
  const input = happyInput();
  input.issueComments = [statusComment({ head: "b".repeat(40) }), summaryComment()];
  const result = evaluateAssertions(input);
  assert.equal(assertion(result, "status-comment").pass, false);
});

test("inline count must reconcile with the checklist posted count", () => {
  const input = happyInput();
  input.issueComments = [statusComment({ inlineCount: 2 }), summaryComment()];
  const result = evaluateAssertions(input);
  assert.equal(assertion(result, "inline-comment").pass, false);
  assert.match(assertion(result, "inline-comment").detail, /bot inline comments=1/);
});

test("human inline comments do not count toward the bot inline assertion", () => {
  const input = happyInput();
  input.reviewComments = [{ user: { login: "michaelruelas" }, body: "nice" }];
  const result = evaluateAssertions(input);
  assert.equal(assertion(result, "inline-comment").pass, false);
});

test("degraded partial-failure template is detected and fails not-degraded", () => {
  const body = [
    "## Boop review",
    "",
    "## TL;DR",
    "",
    "The multi-expert review could not run to completion. This is not an approval.",
    "",
    "## Audit status",
  ].join("\n");
  assert.equal(isDegradedSummary(body), true);
  const input = happyInput();
  input.issueComments = [statusComment(), summaryComment(body)];
  const result = evaluateAssertions(input);
  assert.equal(result.degraded, true);
  assert.equal(assertion(result, "not-degraded").pass, false);
});

test("clean placeholder template is detected as degraded", () => {
  assert.equal(
    isDegradedSummary(
      "No blocking issues found. The diff is small and well-scoped. The multi-expert review did not flag anything actionable.",
    ),
    true,
  );
  assert.equal(isDegradedSummary("## Boop review\n\nA real summary with findings."), false);
});

test("strict manifest overrides the by-delivery proof: local-recorder fails artifact-mode-github", () => {
  const input = happyInput();
  const byDelivery = evaluateAssertions(input);
  assert.equal(assertion(byDelivery, "artifact-mode-github").pass, true);
  const strict = evaluateAssertions({
    ...input,
    manifest: { run: { mode: "local-recorder" }, totals: { deliveredToGithub: false } },
  });
  assert.equal(assertion(strict, "artifact-mode-github").pass, false);
  const strictOk = evaluateAssertions({
    ...input,
    manifest: { run: { mode: "github" }, totals: { deliveredToGithub: true } },
  });
  assert.equal(assertion(strictOk, "artifact-mode-github").pass, true);
});

test("checklist helpers parse posted count and passed stages", () => {
  const body = statusComment({ inlineCount: 3 }).body;
  assert.equal(parseInlinePostedCount(body), 3);
  assert.deepEqual(parseChecklistPassed(body), [
    "handshake",
    "fetch",
    "summary",
    "inlines",
    "fix",
    "cleanup",
  ]);
  assert.equal(parseRunId(summaryComment().body), RUN_ID);
});

test("classic token scopes: delete_repo is required, empty header (fine-grained) passes", () => {
  assert.deepEqual(missingClassicScopes("admin:org, repo, workflow"), ["delete_repo"]);
  assert.deepEqual(missingClassicScopes("admin:org, repo, delete_repo"), []);
  assert.deepEqual(missingClassicScopes(""), []);
  assert.deepEqual(missingClassicScopes(null), []);
});

test("nightly dedupe marker and title are keyed by UTC date", () => {
  assert.equal(nightlyMarker("2026-12-28"), "canary-night-2026-12-28");
  assert.equal(
    nightlyTitle("2026-12-28"),
    "[canary] nightly mode=github smoke failed 2026-12-28 (canary-night-2026-12-28)",
  );
});
