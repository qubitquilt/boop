import assert from "node:assert/strict";
import { test } from "node:test";
import {
  resolveToken,
  UsageError,
  evaluateAssertions,
  findManifestArtifact,
  findSummaryComment,
  isDegradedSummary,
  missingClassicScopes,
  nightlyMarker,
  nightlyTitle,
  parseArgs,
  parseChecklistPassed,
  parseInlineChecklist,
  parseInlinePostedCount,
  parseRunId,
} from "./smoke.mjs";

const HEAD = "90627ab05f71f761631a96a1bdd8101166f24f91";
const RUN_ID = "boop-review-qubitquilt-boop-88ca44e946";

function statusComment({ inlineCount = 1, head = HEAD, inlineDetail = null } = {}) {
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
      `- [x] Post inline findings — ${inlineDetail ?? `${inlineCount} posted`}`,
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

// --- PR #1615 rework: checklist shapes (inlinesChecklistUpdate) -------------

test("parseInlineChecklist parses every rendered shape", () => {
  const body = (detail) => statusComment({ inlineDetail: detail }).body;
  assert.deepEqual(parseInlineChecklist(body("none")), {
    posted: 0, attempted: 0, skipped: 0, unanchored: 0,
  });
  assert.deepEqual(parseInlineChecklist(body("3 posted")), {
    posted: 3, attempted: 3, skipped: 0, unanchored: 0,
  });
  assert.deepEqual(parseInlineChecklist(body("2/3 posted")), {
    posted: 2, attempted: 3, skipped: 0, unanchored: 0,
  });
  assert.deepEqual(parseInlineChecklist(body("2/3 posted, 1 skipped")), {
    posted: 2, attempted: 3, skipped: 1, unanchored: 0,
  });
  assert.deepEqual(
    parseInlineChecklist(body("2/3 posted, 1 skipped, 1 unanchored (in summary)")),
    { posted: 2, attempted: 3, skipped: 1, unanchored: 1 },
  );
  assert.deepEqual(parseInlineChecklist(body("2 unanchored (in summary)")), {
    posted: 0, attempted: 0, skipped: 0, unanchored: 2,
  });
  assert.equal(parseInlineChecklist(body("posting…")), null);
});

test("parseInlineChecklist parses skipped and unanchored suffix forms", () => {
  const body = (detail) => statusComment({ inlineDetail: detail }).body;
  assert.deepEqual(parseInlineChecklist(body("2/3 posted, 1 skipped")), {
    posted: 2, attempted: 3, skipped: 1, unanchored: 0,
  });
  assert.deepEqual(parseInlineChecklist(body("2/3 posted, 4 unanchored (in summary)")), {
    posted: 2, attempted: 3, skipped: 0, unanchored: 4,
  });
  assert.deepEqual(
    parseInlineChecklist(body("2/3 posted,  1 skipped,  4 unanchored (in summary)")),
    { posted: 2, attempted: 3, skipped: 1, unanchored: 4 },
  );
  assert.deepEqual(parseInlineChecklist(body("3 posted, 2 skipped")), {
    posted: 3, attempted: 3, skipped: 2, unanchored: 0,
  });
});

test("fraction checklist form reconciles: 2 posted of 3 attempted with 2 bot inlines passes", () => {
  const input = happyInput();
  input.issueComments = [
    statusComment({ inlineDetail: "2/3 posted, 1 skipped" }),
    summaryComment(),
  ];
  input.reviewComments = [inlineComment(), inlineComment()];
  const result = evaluateAssertions(input);
  assert.equal(assertion(result, "inline-comment").pass, true);
});

test("unparsed checklist detail FAILS the inline assertion (no pass-through)", () => {
  const input = happyInput();
  input.issueComments = [
    statusComment({ inlineDetail: "posting…" }),
    summaryComment(),
  ];
  const result = evaluateAssertions(input);
  assert.equal(assertion(result, "inline-comment").pass, false);
  assert.match(assertion(result, "inline-comment").detail, /unparsed/);
});

test("'none' checklist shape fails inline even when a bot inline exists", () => {
  const input = happyInput();
  input.issueComments = [statusComment({ inlineDetail: "none" }), summaryComment()];
  const result = evaluateAssertions(input);
  assert.equal(assertion(result, "inline-comment").pass, false);
});

test("unanchored-only shape reconciles as posted=0 and fails inline", () => {
  const input = happyInput();
  input.issueComments = [
    statusComment({ inlineDetail: "2 unanchored (in summary)" }),
    summaryComment(),
  ];
  const result = evaluateAssertions(input);
  assert.equal(assertion(result, "inline-comment").pass, false);
  assert.match(assertion(result, "inline-comment").detail, /unanchored=2/);
});

// --- PR #1615 rework: summary selection (reviewHeader / re-review) -----------

test("re-review header ## Boop re-review #2 is accepted as a summary", () => {
  const input = happyInput();
  input.issueComments = [
    statusComment(),
    summaryComment("## Boop re-review #2\n\nSecond-round narrative."),
  ];
  const result = evaluateAssertions(input);
  assert.equal(assertion(result, "summary-lands").pass, true);
  assert.equal(result.allPass, true);
});

test("stale summary first, current-head re-review second: selects current by footer SHA", () => {
  const stale = {
    user: { login: "booppr[bot]" },
    body: [
      "## Boop review",
      "",
      `<!-- boop-head-sha: ${"a".repeat(40)} -->`,
      "<!-- boop-review-id: boop-old -->",
    ].join("\n"),
  };
  const current = {
    user: { login: "booppr[bot]" },
    body: [
      "## Boop re-review #2",
      "",
      `<!-- boop-head-sha: ${HEAD} -->`,
      `<!-- boop-review-id: ${RUN_ID} -->`,
    ].join("\n"),
  };
  assert.equal(findSummaryComment([stale, current], HEAD), current);
  const input = happyInput();
  input.issueComments = [statusComment(), stale, current];
  const result = evaluateAssertions(input);
  assert.equal(result.runId, RUN_ID);
  assert.equal(result.allPass, true);
});

test("stale-only summary with a different head SHA reads as not landed (null)", () => {
  const stale = {
    user: { login: "booppr[bot]" },
    body: ["## Boop review", "", `<!-- boop-head-sha: ${"a".repeat(40)} -->`].join("\n"),
  };
  assert.equal(findSummaryComment([stale], HEAD), null);
  const input = happyInput();
  input.issueComments = [statusComment({ inlineDetail: "none" }), stale];
  const result = evaluateAssertions(input);
  assert.equal(assertion(result, "summary-lands").pass, false);
});

// --- PR #1615 rework: strict argument parsing --------------------------------

test("parseArgs accepts each single mode and both nightly spellings", () => {
  assert.deepEqual(parseArgs([]), { mode: "run", nightlyDate: null });
  assert.deepEqual(parseArgs(["--dry-run"]), { mode: "dry-run", nightlyDate: null });
  assert.deepEqual(parseArgs(["--preflight-only"]), { mode: "preflight", nightlyDate: null });
  assert.deepEqual(parseArgs(["--seed-invalid-token"]), {
    mode: "seed-invalid-token", nightlyDate: null,
  });
  assert.deepEqual(parseArgs(["--nightly", "2026-12-28"]), {
    mode: "nightly", nightlyDate: "2026-12-28",
  });
  assert.deepEqual(parseArgs(["--nightly=2026-12-28"]), {
    mode: "nightly", nightlyDate: "2026-12-28",
  });
});

test("parseArgs fails fast on unknown, misspelled, alias, and positional arguments", () => {
  for (const argv of [
    ["--preflight_only"],
    ["--nighly", "2026-12-28"],
    ["--date", "2026-12-28"],
    ["2026-12-28"],
    ["--unknown"],
  ]) {
    assert.throws(() => parseArgs(argv), UsageError, argv.join(" "));
  }
});

test("parseArgs rejects conflicting mode flags in both orders and duplicates", () => {
  assert.throws(() => parseArgs(["--dry-run", "--nightly", "2026-12-28"]), UsageError);
  assert.throws(() => parseArgs(["--nightly", "2026-12-28", "--dry-run"]), UsageError);
  assert.throws(() => parseArgs(["--dry-run", "--dry-run"]), UsageError);
  assert.throws(
    () => parseArgs(["--nightly", "2026-12-28", "--nightly", "2026-12-29"]),
    UsageError,
  );
  assert.throws(() => parseArgs(["--preflight-only", "--seed-invalid-token"]), UsageError);
});

test("parseArgs requires a YYYY-MM-DD date for --nightly", () => {
  assert.throws(() => parseArgs(["--nightly"]), UsageError);
  assert.throws(() => parseArgs(["--nightly", "--dry-run"]), UsageError);
  assert.throws(() => parseArgs(["--nightly=2026/12/28"]), UsageError);
  assert.throws(() => parseArgs(["--nightly="]), UsageError);
});

// --- PR #1615 rework: manifest artifact selection ----------------------------

test("findManifestArtifact matches s3_key basename, ignoring freeze-manifest decoys", () => {
  const freeze = {
    id: 11, run_id: RUN_ID, kind: "manifest",
    s3_key: "runs/x/manifest/input.json", uploaded: true,
  };
  const target = {
    id: 12, run_id: RUN_ID, kind: "manifest",
    s3_key: "runs/x/artifacts/artifact.manifest.json", uploaded: true,
  };
  const log = {
    id: 13, run_id: RUN_ID, kind: "log",
    s3_key: "runs/x/artifacts/run.log", uploaded: true,
  };
  assert.equal(findManifestArtifact([freeze, log, target]), target);
  assert.equal(findManifestArtifact([freeze, log]), null);
  assert.equal(findManifestArtifact([]), null);
  assert.equal(findManifestArtifact(undefined), null);
});

// --- gh token resolution (PR #1668) -------------------------------------

test("resolveToken probes executability and names the failure mode", () => {
  const env = {};
  const candidates = ["/fake/non-executable", "/fake/working"];
  const access = (path) => {
    if (path === "/fake/non-executable") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  };
  const exec = (path) => {
    if (path === "/fake/working") return "probed-token\n";
    throw new Error("unexpected candidate");
  };
  assert.equal(resolveToken({ env, candidates, access, exec }), "probed-token");

  const none = resolveToken({ env, candidates: ["/fake/a", "/fake/b"], access: () => { throw new Error("ENOENT"); }, exec });
  assert.deepEqual(none, { kind: "notFound", candidates: ["/fake/a", "/fake/b"] });

  const authErr = new Error("not logged in");
  const failed = resolveToken({
    env,
    candidates: ["/fake/working"],
    access: () => {},
    exec: () => { throw authErr; },
  });
  assert.equal(failed.kind, "authFailed");
  assert.equal(failed.path, "/fake/working");
  assert.equal(failed.error, authErr);

  const empty = resolveToken({ env, candidates: ["/fake/empty"], access: () => {}, exec: () => "  \n" });
  assert.deepEqual(empty, { kind: "empty", path: "/fake/empty" });
});

test("resolveToken honors GITHUB_TOKEN as the third env fallback", () => {
  const result = resolveToken({
    env: { GITHUB_TOKEN: "github-env-token" },
    access: () => { throw new Error("not reached"); },
    exec: () => { throw new Error("not reached"); },
  });
  assert.equal(result, "github-env-token");
});

test("resolveToken returns BOOP_SMOKE_GH_TOKEN env var when set", () => {
  const orig = process.env.BOOP_SMOKE_GH_TOKEN;
  process.env.BOOP_SMOKE_GH_TOKEN = "test-token-from-env";
  try {
    const result = resolveToken();
    assert.equal(result, "test-token-from-env");
  } finally {
    if (orig === undefined) delete process.env.BOOP_SMOKE_GH_TOKEN;
    else process.env.BOOP_SMOKE_GH_TOKEN = orig;
  }
});

test("resolveToken returns GH_TOKEN when BOOP_SMOKE_GH_TOKEN is not set", () => {
  const origBoop = process.env.BOOP_SMOKE_GH_TOKEN;
  const origGh = process.env.GH_TOKEN;
  delete process.env.BOOP_SMOKE_GH_TOKEN;
  process.env.GH_TOKEN = "test-gh-token";
  try {
    const result = resolveToken();
    assert.equal(result, "test-gh-token");
  } finally {
    delete process.env.GH_TOKEN;
    if (origBoop === undefined) delete process.env.BOOP_SMOKE_GH_TOKEN;
    else process.env.BOOP_SMOKE_GH_TOKEN = origBoop;
    if (origGh !== undefined) process.env.GH_TOKEN = origGh;
  }
});
