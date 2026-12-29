import { test } from "node:test";
import assert from "node:assert/strict";

import { CHECKLIST_ROWS } from "./checklist.ts";
import { formatReviewComment, unanchoredBullet } from "./summary_format.ts";
import { appendAlsoFlaggedSection } from "./summary_reconcile.ts";
import type { SummaryLintReport } from "./summary_lint.ts";
import type { Finding } from "../types.ts";
import {
  postStatus,
  postReview,
  postInlineComments,
  dropUnreferencedPathLineRefs,
  updateStatusChecklist,
  renderArtifactsBlock,
} from "./github/comments.ts";
import {
  makeOctokit,
  ensureStatusComment,
  renderInitialStatusBody,
  readWorkflowState,
  writeWorkflowState,
  inlineKeyForComment,
  appendInlineKeyMarker,
  parseInlineKey,
  listExistingInlineComments,
  cleanupPriorReview,
  bodyNamesReview,
  renderReviewIdMarker,
  renderHeadShaMarker,
} from "./github.ts";
import {
  DEGRADED_MARKER_PREFIX,
  HTML_COMMENT_CLOSE,
  renderDegradedMarker,
} from "./github/markers.ts";
import { compareCodeUnit } from "./strings.ts";

const ctx = {
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: "42",
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
  prBaseRef: "main",
  previousHeadSha: null,
  statusCommentId: 100,
  reactionCommentId: 200,
  reviewNumber: 1,
  botLogin: "booppr[bot]",
  reviewId: "test-review-uuid",
  runUrl: "https://app.booppr.com/t/qubitquilt/runs/boop-x",
  prUrl: "https://app.booppr.com/t/qubitquilt/prs/qubitquilt/boop/42",
};

// --- helpers ------------------------------------------------------------

function makeFakeOctokit(handlers = {}) {
  const calls = [];
  const rest = {
    issues: {
      getComment: async (args) => {
        calls.push({ getComment: args });
        return (handlers.getComment || (async () => ({ data: { body: "" } })))(args);
      },
      updateComment: async (args) => {
        calls.push({ updateComment: args });
        return (handlers.updateComment || (async () => ({ data: {} })))(args);
      },
      createComment: async (args) => {
        calls.push({ createComment: args });
        return (handlers.createComment || (async () => ({ data: { id: 555 } })))(args);
      },
      listComments: async (args) => {
        calls.push({ listComments: args });
        return (handlers.listComments || (async () => ({ data: [] })))(args);
      },
    },
    pulls: {
      createReviewComment: async (args) => {
        calls.push({ createReviewComment: args });
        return (handlers.createReviewComment || (async () => ({ data: {} })))(args);
      },
      listReviewComments: async (args) => {
        calls.push({ listReviewComments: args });
        return (handlers.listReviewComments || (async () => ({ data: [] })))(args);
      },
    },
  };
  return {
    rest,
    calls,
    issues: rest.issues,
    pulls: rest.pulls,
  };
}

function recordingLogger() {
  const log = [];
  return {
    log: (stage, msg, extra) => log.push({ level: "INFO", stage, msg, ...extra }),
    errlog: (stage, msg, extra) => log.push({ level: "ERROR", stage, msg, ...extra }),
    out: log,
  };
}

// --- makeOctokit -------------------------------------------------------

test("makeOctokit wraps the auth in an Octokit-shaped object", () => {
  const FakeOctokit = function (init) { this.init = init; };
  const oct = makeOctokit("tok", { OctokitCtor: FakeOctokit });
  assert.deepEqual(oct.init, { auth: "tok" });
});

// --- postStatus --------------------------------------------------------

test("postStatus skips when octokit or statusCommentId is missing", async () => {
  const log = recordingLogger();
  await postStatus("auth", undefined, { ...ctx, statusCommentId: null }, {
    octokit: makeFakeOctokit(),
    ...log,
  });
  // Second call: octokit is null.
  await postStatus("auth", undefined, ctx, { octokit: null, ...log });
  // The skip line should appear in log. The msg is the discriminator
  // here (the stage field is overlaid by extra in the logger helper).
  assert.ok(
    log.out.some((l) => /skip/.test(l.msg)),
    "expected a 'skip' log entry when octokit or statusCommentId missing",
  );
});

// The status comment has no reaction surface: the receiver's 👀
// on the trigger comment is the only reaction, and the checklist
// is the only progress surface.

test("postStatus ignores non-failure stages (the checklist is the surface)", async () => {
  let reads = 0;
  const octokit = makeFakeOctokit({
    getComment: async () => {
      reads++;
      return { data: { body: "header + checklist" } };
    },
    updateComment: async () => {
      throw new Error("must not PATCH on a passing stage");
    },
  });
  const log = recordingLogger();
  await postStatus("auth", undefined, ctx, { octokit, ...log });
  await postStatus("clone", undefined, ctx, { octokit, ...log });
  await postStatus("review", undefined, ctx, { octokit, ...log });
  await postStatus("done", undefined, ctx, { octokit, ...log });
  assert.equal(reads, 0, "no body read for non-failure stages");
  assert.ok(
    log.out.some((l) => /no visible status change/.test(l.msg)),
    "expected the no-op log line",
  );
});

test("postStatus surfaces a failure with a collapsed error block", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    getComment: async () => ({ data: { body: "header + checklist" } }),
    updateComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postStatus("failed", "summary parse failed", ctx, {
    octokit, log: () => {}, errlog: () => {},
  });
  assert.match(captured.body, /\*\*Review failed\.\*\* summary parse failed/);
  assert.match(captured.body, /<details><summary>Error details<\/summary>/);
  assert.match(captured.body, /summary parse failed/);
  // No timeline, no timestamp.
  assert.doesNotMatch(captured.body, /boop-timeline/);
  assert.doesNotMatch(captured.body, /\d\d:\d\d:\d\dZ/);
});

test("postStatus replaces an earlier failure report (latest failure wins)", async () => {
  let served = "header + checklist";
  const updates = [];
  const octokit = makeFakeOctokit({
    getComment: async () => ({ data: { body: served } }),
    updateComment: async (args) => {
      updates.push(args);
      // Mirror GitHub: the next read sees the PATCHed body.
      served = args.body;
      return { data: {} };
    },
  });
  await postStatus("failed", "first failure", ctx, { octokit, log: () => {}, errlog: () => {} });
  await postStatus("failed", "second failure", ctx, { octokit, log: () => {}, errlog: () => {} });
  assert.equal(updates.length, 2);
  const blocks = updates[1].body.match(/boop-failure/g) || [];
  assert.equal(blocks.length, 1, "one failure block per comment");
  assert.match(updates[1].body, /second failure/);
  assert.doesNotMatch(updates[1].body, /first failure/);
});

test("postStatus caps the failure body at GitHub's limit", async () => {
  let captured;
  const huge = "x".repeat(200000);
  const octokit = makeFakeOctokit({
    getComment: async () => ({ data: { body: "header" } }),
    updateComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postStatus("failed", huge, ctx, { octokit, log: () => {}, errlog: () => {} });
  assert.ok(captured.body.length <= 60000);
  assert.match(captured.body, /…\(truncated\)/);
});


test("postStatus on failed sweeps pending/in-progress checklist rows", async () => {
  // A failed run must not leave "running" rows under the failure
  // entry. Pending/in-progress rows move to "skipped (run
  // failed)"; done rows keep their state and detail.
  let captured;
  const checklist = [
    "<!-- boop-checklist -->",
    "### Progress",
    "",
    "- [x] Prepare the repository — commit abc1234",
    "- [x] Check prior findings — none (first review)",
    "- [ ] Plan the review — running",
    "- [ ] Run review lenses",
    "- [ ] Post the review summary",
    "<!-- /boop-checklist -->",
  ].join("\n");
  const octokit = makeFakeOctokit({
    getComment: async () => ({
      data: { body: `header\n\n${checklist}` },
    }),
    updateComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postStatus("failed", "summary parse failed", ctx, {
    octokit, log: () => {}, errlog: () => {},
  });
  // Done rows untouched.
  assert.match(captured.body, /- \[x\] Prepare the repository — commit abc1234/);
  assert.match(captured.body, /- \[x\] Check prior findings — none \(first review\)/);
  // In-progress + pending rows closed out.
  assert.match(captured.body, /- \[ \] ~~Plan the review~~ — skipped \(run failed\)/);
  assert.match(captured.body, /- \[ \] ~~Run review lenses~~ — skipped \(run failed\)/);
  assert.match(captured.body, /- \[ \] ~~Post the review summary~~ — skipped \(run failed\)/);
  // The failure block still lands.
  assert.match(captured.body, /\*\*Review failed\.\*\* summary parse failed/);
});

test("postStatus on a non-failed stage leaves the checklist rows alone", async () => {
  let reads = 0;
  const octokit = makeFakeOctokit({
    getComment: async () => {
      reads++;
      return { data: { body: "header\n<!-- boop-checklist -->\n- [ ] Plan the review — running\n<!-- /boop-checklist -->" } };
    },
    updateComment: async () => {
      throw new Error("must not PATCH on a passing stage");
    },
  });
  await postStatus("done", undefined, ctx, { octokit, log: () => {}, errlog: () => {} });
  assert.equal(reads, 0);
});

test("postStatus swallows errors (best-effort)", async () => {
  const log = recordingLogger();
  const octokit = makeFakeOctokit({
    getComment: async () => { throw new Error("boom"); },
  });
  await postStatus("failed", "reason", ctx, { octokit, ...log });
  assert.ok(log.out.some((l) => l.level === "ERROR" && /comment update failed/.test(l.msg)));
});

// --- updateStatusChecklist ----------------------------------------------

test("updateStatusChecklist: inserts the unchecked checklist into the status comment", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    getComment: async () => ({
      data: { body: "**Reviewing `abc`** (review)\n\nUpdates appear here as the run progresses." },
    }),
    updateComment: async (args) => { captured = args; return { data: {} }; },
  });
  await updateStatusChecklist(
    ctx,
    { octokit, log: () => {}, errlog: () => {} },
    { prepare: { state: "in_progress" } },
  );
  assert.match(captured.body, /<!-- boop-checklist -->/);
  assert.match(captured.body, /- \[ \] Prepare the repository/);
  assert.match(captured.body, /- \[ \] Post the review summary/);
  // The hidden state marker (added after this call) is preserved.
});

test("updateStatusChecklist: checks rows off and merges into the existing section", async () => {
  let served =
    "header\n<!-- boop-checklist -->\n### Progress\n\n- [ ] Prepare the repository\n- [ ] Read the diff and context\n- [ ] Plan the review\n- [ ] Run review lenses\n- [ ] Check prior findings\n- [ ] Verify findings\n- [ ] Write the review\n- [ ] Retire prior review\n- [ ] Post the review summary\n- [ ] Post inline findings\n- [ ] Auto-fix findings\n<!-- /boop-checklist -->\n";
  const updates = [];
  const octokit = makeFakeOctokit({
    getComment: async () => ({ data: { body: served } }),
    updateComment: async (args) => {
      updates.push(args);
      // Mirror GitHub: the next read sees the PATCHed body.
      served = args.body;
      return { data: {} };
    },
  });
  const deps = { octokit, log: () => {}, errlog: () => {} };
  await updateStatusChecklist(ctx, deps, { prepare: { state: "done" } });
  await updateStatusChecklist(ctx, deps, {
    verify: { state: "done", detail: "3 findings kept, 1 rejected" },
  });
  assert.equal(updates.length, 2);
  assert.match(updates[0].body, /- \[x\] Prepare the repository/);
  assert.match(updates[1].body, /- \[x\] Verify findings — 3 findings kept, 1 rejected/);
  // First update persisted — second body still shows prepare done.
  assert.match(updates[1].body, /- \[x\] Prepare the repository/);
});

test("updateStatusChecklist: skips the PATCH when the merged checklist is unchanged", async () => {
  const body = "header\n<!-- boop-checklist -->\n### Progress\n\n- [x] Prepare the repository\n- [ ] Read the diff and context\n- [ ] Plan the review\n- [ ] Run review lenses\n- [ ] Check prior findings\n- [ ] Verify findings\n- [ ] Write the review\n- [ ] Retire prior review\n- [ ] Post the review summary\n- [ ] Post inline findings\n- [ ] Auto-fix findings\n<!-- /boop-checklist -->";
  const octokit = makeFakeOctokit({
    getComment: async () => ({ data: { body } }),
    updateComment: async () => { throw new Error("must not PATCH"); },
  });
  await assert.doesNotReject(() =>
    updateStatusChecklist(
      ctx,
      { octokit, log: () => {}, errlog: () => {} },
      { prepare: { state: "done" } },
    ),
  );
});

test("updateStatusChecklist: skips without a comment id and on an empty update", async () => {
  let read = 0;
  const octokit = makeFakeOctokit({
    getComment: async () => { read += 1; return { data: { body: "x" } }; },
    updateComment: async () => { throw new Error("must not PATCH"); },
  });
  const deps = { octokit, ...recordingLogger(), errlog: () => {} };
  await updateStatusChecklist(
    { ...ctx, statusCommentId: null },
    deps,
    { prepare: { state: "done" } },
  );
  await updateStatusChecklist(ctx, deps, {});
  assert.equal(read, 0, "must not read the comment in skip cases");
});

test("updateStatusChecklist: swallows GitHub errors (best-effort)", async () => {
  const log = recordingLogger();
  const octokit = makeFakeOctokit({
    getComment: async () => { throw new Error("rate limited"); },
  });
  await updateStatusChecklist(
    ctx,
    { octokit, ...log },
    { prepare: { state: "done" } },
  );
  assert.ok(log.out.some((l) => l.level === "ERROR" && /checklist update failed/.test(l.msg)));
});

// --- postReview --------------------------------------------------------

test("postReview posts summary with head-SHA marker", async () => {  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, "## TL;DR\nLooks good.", 1, "high", ctx);
  assert.equal(captured.owner, "qubitquilt");
  assert.equal(captured.repo, "boop");
  assert.equal(captured.issue_number, 42);
  assert.match(captured.body, /## Boop review/);
  assert.match(captured.body, /!\[Confidence: High\]\(https:\/\/shieldcn\.dev\/badge\/Confidence-High-brightgreen\.svg\?size=xs\)/);
  assert.match(captured.body, /<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->/);
});

test("postReview stamps the degraded marker beside the head SHA (BOOP-1128)", async () => {
  let captured: { body: string } | undefined;
  const octokit = makeFakeOctokit({
    createComment: async (args) => {
      captured = args as { body: string };
      return { data: {} };
    },
  });
  await postReviewForLint(octokit, "## TL;DR\nCould not complete.", {
    confidence: "low",
    reviewNumber: 2,
    degradedReason: "2 failed experts",
  });
  assert.ok(captured);
  assert.match(captured.body, /<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->/);
  assert.match(captured.body, /<!-- boop-review-degraded: 2 failed experts -->/);
  assert.match(
    captured.body,
    /<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->\n<!-- boop-review-degraded: 2 failed experts -->/,
    "the degraded marker must ride beside the head SHA marker",
  );
});

test("postReview omits the degraded marker for a complete review (BOOP-1128)", async () => {
  let captured: { body: string } | undefined;
  const octokit = makeFakeOctokit({
    createComment: async (args) => {
      captured = args as { body: string };
      return { data: {} };
    },
  });
  await postReview(octokit, "## TL;DR\nLooks good.", 1, "high", ctx);
  assert.ok(captured);
  assert.match(captured.body, /<!-- boop-head-sha:/);
  assert.doesNotMatch(captured.body, /boop-review-degraded/);
});

test("postReview emits the degraded marker for an empty-string reason (BOOP-1128)", async () => {
  let captured: { body: string } | undefined;
  const octokit = makeFakeOctokit({
    createComment: async (args) => {
      captured = args as { body: string };
      return { data: {} };
    },
  });
  await postReviewForLint(octokit, "## TL;DR\nCould not complete.", {
    confidence: "low",
    degradedReason: "",
  });
  assert.ok(captured);
  assert.match(captured.body, /<!-- boop-review-degraded: incomplete -->/);
});

test("renderDegradedMarker cannot break out of the HTML comment (BOOP-1128)", () => {
  const marker = renderDegradedMarker("2 failed experts\n--> ---> ----");
  assert.ok(marker.startsWith(DEGRADED_MARKER_PREFIX));
  assert.ok(marker.endsWith(HTML_COMMENT_CLOSE));
  const body = marker.slice(DEGRADED_MARKER_PREFIX.length, -HTML_COMMENT_CLOSE.length);
  assert.doesNotMatch(body, /[\r\n>]/, "newlines and > are stripped");
  assert.doesNotMatch(body, /--/, "every dash pair is neutralized");
  assert.equal(marker.split("<!--").length, 2, "one opening delimiter");
  assert.equal(marker.split("-->").length, 2, "one closing delimiter");
});

test("postReview retries the summary POST on a transient 5xx (run 339 dead-egg)", async () => {
  let attempts = 0;
  let captured: { body: string } | undefined;
  const octokit = makeFakeOctokit({
    createComment: async (args) => {
      attempts++;
      if (attempts === 1) {
        // GitHub dropped a 500 mid-publish (seen on run
        // boop-qubitquilt-boop-339-d36401e).
        throw Object.assign(new Error("POST /repos/... - 500"), { status: 500 });
      }
      captured = args as { body: string };
      return { data: {} };
    },
  });
  await postReview(octokit, "## TL;DR\nLooks good.", 1, "high", ctx);
  assert.equal(attempts, 2, "first attempt 500s, second succeeds");
  assert.ok(captured, "summary comment eventually created");
  assert.match(captured.body, /<!-- boop-head-sha:/);
});

test("postReview does NOT retry a 4xx-shaped API error", async () => {
  let attempts = 0;
  const octokit = makeFakeOctokit({
    createComment: async () => {
      attempts++;
      throw Object.assign(new Error("Validation Failed"), { status: 422 });
    }
  });
  await assert.rejects(() => postReview(octokit, "## TL;DR\nnope", 1, "high", ctx), /Validation/);
  assert.equal(attempts, 1, "4xx is an answer, not a hiccup");
});

test("postReview answers null when the created comment carries no id (BOOP-437 F2)", async () => {
  // The summary comment LANDED either way; only its id is unknown.
  // Reverting the null-safe extraction to `posted.data.id` throws on
  // this payload — the suite must notice the revert, not inherit a
  // crash on a shape the boundary type now declares possible.
  const octokit = makeFakeOctokit({
    createComment: async () => ({ data: {} }),
  });
  const id = await postReview(octokit, "## TL;DR\nLooks good.", 1, "high", ctx);
  assert.equal(id, null);
  // The landed claim above is checked, not narrated: the POST fired
  // (after the listComments dedup sweep) and only its id was unknown.
  assert.ok(octokit.calls.some((c) => c.createComment), "the summary POST fired");
});

test("postReview answers null when the payload has no data at all (BOOP-437 F2)", async () => {
  // The `data?` hop of the guard: an absent payload is a declared
  // shape (BOOP-437 F1), so it must answer null, not throw.
  const octokit = makeFakeOctokit({
    createComment: async () => ({}),
  });
  const id = await postReview(octokit, "## TL;DR\nLooks good.", 1, "high", ctx);
  assert.equal(id, null);
  assert.ok(octokit.calls.some((c) => c.createComment), "the summary POST fired");
});

test("postReview retries the summary POST on a transport failure (no status)", async () => {
  let attempts = 0;
  const octokit = makeFakeOctokit({
    createComment: async (args) => {
      attempts++;
      if (attempts === 1) throw new TypeError("fetch failed");
      return { data: {} };
    },
  });
  await postReview(octokit, "body", 1, "high", ctx);
  assert.equal(attempts, 2);
});

test("postReview uses re-review header when reviewNumber > 1", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, "body", 3, "low", ctx);
  assert.match(captured.body, /## Boop re-review #3/);
  assert.match(captured.body, /!\[Confidence: Low\]\(https:\/\/shieldcn\.dev\/badge\/Confidence-Low-critical\.svg\?size=xs\)/);
  assert.match(captured.body, /review #3/);
});

test("postReview renders the verdict badge beside confidence when given", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, "body", 1, "medium", ctx, {}, undefined, null, null, "changes-requested");
  assert.match(captured.body, /!\[Confidence: Medium\]/);
  assert.match(captured.body, /!\[Verdict: Changes requested\]/);
  // No verdict passed → confidence alone (back-compat).
  let bare;
  const octokit2 = makeFakeOctokit({
    createComment: async (args) => { bare = args; return { data: {} }; },
  });
  await postReview(octokit2, "body", 1, "medium", ctx);
  assert.match(bare.body, /!\[Confidence: Medium\]/);
  assert.ok(!bare.body.includes("![Verdict:"));
});

test("postReview strips emoji from the body before posting", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, "## TL;DR\nClean change ✅ with `d` → `document`.", 1, "high", ctx);
  assert.match(captured.body, /Clean change with `d` → `document`\./);
  // Strict: the posted body carries no emoji codepoint anywhere. The
  // chrome is badge images, whose alt text and URL carry none, so a
  // single scan over the whole body is the honest assertion (an
  // `|| captured.body.includes("![")` escape hatch would be
  // satisfiable by the confidence badge alone).
  assert.doesNotMatch(
    captured.body,
    /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/u,
    `emoji must not ship; got: ${captured.body}`,
  );
});

test("postReview drops a findings sub-line whose only reference was unreferenced", async () => {
  // The placement check strips the bare path:line token but leaves
  // the backtick pair inside the tags, so the residue ships as
  // `<sub>``</sub>`. The assertion must cover that shape — a filter
  // that only matches a truly empty tag would pass this test while
  // still shipping the blank location row.
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  const body = [
    "## Findings",
    "",
    "- ![B1 Blocking](x) **Fix it**",
    "  <sub>`src/gone.ts:9`</sub>",
  ].join("\n");
  await postReview(octokit, body, 1, "high", ctx, {}, new Set());
  // The footer's own <sub> stays; the finding's blank location row
  // (with or without the stray backticks) must not.
  assert.doesNotMatch(captured.body, /<sub>[`\s]*<\/sub>/, `blank location row shipped: ${captured.body}`);
  assert.doesNotMatch(captured.body, /``/);
  assert.match(captured.body, /\*\*Fix it\*\*/);
});

test("postReview: a zero-inline-key run keeps the presented table rendering", async () => {
  // B1 (PR #687 review): when every finding failed to anchor, the
  // inline key set is empty. The old empty-keys branch trimmed and
  // collapsed every line, which ate the blank line before the table
  // and the one after `</details>` — the whole comment then rendered
  // as literal text. Pin the composed path end to end.
  const presented = [
    "## Findings",
    "",
    "| ID | Finding |",
    "| -- | ------- |",
    "| ![B1 Blocking](x) | **Fix it**<br><sub>`src/gone.ts:9`</sub> |",
    "",
    "## What this PR does well",
    "",
    "Clean change.",
    "",
    "<details>",
    "<summary>Non-Issues (explicitly verified)</summary>",
    "",
    "- Checked and fine.",
    "",
    "</details>",
    "",
    "## Findings without a resolved anchor",
    "",
    "These findings could not be anchored.",
    "",
    "| ID | Finding |",
    "| -- | ------- |",
    "| ![F1 Follow-up](y) | **Keep me**<br><sub>`src/orphan.ts`</sub> |",
  ].join("\n");
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, presented, 1, "high", ctx, {}, new Set());
  const body: string = captured.body;
  // Both tables render: header, separator, and rows contiguous, with
  // the blank lines around them intact.
  assert.match(body, /## Findings\n\n\| ID \| Finding \|\n\| -- \| ------- \|\n\| !\[B1 Blocking\]\(x\) \| \*\*Fix it\*\* \|/);
  assert.match(body, /<\/details>\n\n## Findings without a resolved anchor/);
  assert.match(body, /could not be anchored\.\n\n\| ID \| Finding \|\n\| -- \| ------- \|\n\| !\[F1 Follow-up\]\(y\) \|/);
  // The unreferenced path:line is still dropped, and no residue ships.
  assert.ok(!body.includes(":9"), "unreferenced path:line shipped");
  assert.ok(!/<br><sub>[`\s]*<\/sub>/.test(body), `empty location residue shipped: ${body}`);
});

test("postReview carries the presented findings table through formatter, placement check, and scrub", async () => {
  // F6: the presented table is the composition of formatReviewComment
  // (table reshape + cell escaping) and postReview (placement check,
  // emoji scrub, trim). One anchored and one unanchored location must
  // survive it end to end, and a pipe in a cell body must still be
  // escaped when it reaches the posted body.
  const narrator = [
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| B1 | Blocking | `src/kept.ts:42` | The guard folds instead of guessing |",
    "",
    "## Findings without a resolved anchor",
    "",
    unanchoredBullet("F1", "src/orphan.ts", "`x | y` in the switch"),
    "",
    "Commented",
  ].join("\n");
  const presented = formatReviewComment(narrator, []);
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, presented, 1, "high", ctx, {}, new Set(["src/kept.ts:42"]));
  const body: string = captured.body;
  // The anchored location survives the placement check (its key is
  // in the set).
  assert.match(body, /\*\*The guard folds instead of guessing\*\*<br><sub>`src\/kept\.ts:42`<\/sub> \|/);
  // The unanchored row keeps the bare path (no inline key by
  // definition, so there is no line reference to strip) and the pipe
  // in its body is escaped for the table.
  assert.match(body, /!\[F1 Follow-up\]\([^)]*\) \| \*\*`x \\\| y` in the switch\*\*<br><sub>`src\/orphan\.ts`<\/sub> \|/);
  // Both tables stay contiguous — no stripped blank line between the
  // separator and the rows.
  assert.match(body, /\| ID \| Finding \|\n\| -- \| ------- \|\n\|/);
  // No empty location residue shipped.
  assert.ok(!/<br><sub>[`\s]*<\/sub>/.test(body), `empty location residue shipped: ${body}`);
});

test("postReview trims body to 65KB with truncation marker", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  const huge = "x".repeat(70000);
  await postReview(octokit, huge, 1, "medium", ctx);
  assert.ok(captured.body.length <= 65500);
  assert.match(captured.body, /\u2026\(truncated\)/);
});

test("dropUnreferencedPathLineRefs: strips a table cell's location without leaving an empty sub", () => {
  // The presented findings table carries the location inside the
  // finding cell (`<br><sub>`path:line`</sub>`). A stripped
  // reference must not leave `<br><sub></sub>` behind — the cell
  // would render a blank second line. The strip's real residue is
  // the backtick pair (`<br><sub>``</sub>`): the bare form
  // consumes the token, not the backticks around it.
  const body = [
    "| ![B1 Blocking](x) | **Fix it**<br><sub>`src/gone.ts:9`</sub> |",
    "| ![F1 Follow-up](y) | **Keep me**<br><sub>`src/kept.ts:42`</sub> |",
  ].join("\n");
  const keys = new Set(["src/kept.ts:42"]);
  const out = dropUnreferencedPathLineRefs(body, keys);
  assert.match(out, /\*\*Keep me\*\*<br><sub>`src\/kept\.ts:42`<\/sub>/, "matching reference kept");
  assert.match(out, /\*\*Fix it\*\* \|/, "the finding survives without its location");
  // The strip's real residue is the backtick pair (`<br><sub>``</sub>`):
  // the bare form consumes the token, not the backticks around it.
  // Assert the residue family, not just the empty sub —
  // an empty-sub check alone stays green on code without the fix.
  assert.ok(!/<br><sub>[`\s]*<\/sub>/.test(out), `empty location residue shipped: ${out}`);
});

test("dropUnreferencedPathLineRefs: an empty key set keeps the blank lines the tables need", () => {
  // The normal all-unanchored run has zero inline keys. Blank lines
  // are Markdown block structure: dropping the one before a table
  // header (or the one after a `</details>`) turns the rendered
  // comment into literal text.
  const body = [
    "## Findings",
    "",
    "| ID | Finding |",
    "| -- | ------- |",
    "| ![B1 Blocking](x) | **Fix it**<br><sub>`src/gone.ts:9`</sub> |",
    "",
    "</details>",
    "",
    "## After",
    "",
  ].join("\n");
  const out = dropUnreferencedPathLineRefs(body, new Set());
  assert.match(
    out,
    /## Findings\n\n\| ID \| Finding \|\n\| -- \| ------- \|\n\| !\[B1 Blocking\]\(x\) \| \*\*Fix it\*\* \|/,
    "the table header and rows stay contiguous with their blank line",
  );
  assert.match(out, /<\/details>\n\n## After/, "the blank line after </details> survives");
  assert.ok(!out.includes(":9"), "the unreferenced path:line is dropped");
});

test("dropUnreferencedPathLineRefs: drops path:line with no matching inline", () => {
  // QUB-146: the runner enforces "summary may only
  // reference inline findings" mechanically. A summary
  // mentioning src/foo.ts:42 with no inline at that
  // location has no place for the finding to live — drop
  // the reference rather than post an orphaned
  // path:line that the user can't react to.
  const body =
    "## TL;DR\n\nBug at `src/foo.ts:42`.\n\n" +
    "Note at `src/foo.ts:42` again, and another at `src/foo.ts:43`.";
  const keys = new Set(["src/foo.ts:42"]);
  const out = dropUnreferencedPathLineRefs(body, keys);
  assert.ok(out.includes("`src/foo.ts:42`"), "matching reference kept");
  assert.ok(!out.includes(":43"), "non-matching reference dropped");
});

test("dropUnreferencedPathLineRefs: line with only a bad ref is dropped", () => {
  const body =
    "## TL;DR\n\n" +
    "`src/orphan.ts:7`\n\n" +
    "`src/kept.ts:42`";
  const keys = new Set(["src/kept.ts:42"]);
  const out = dropUnreferencedPathLineRefs(body, keys);
  assert.ok(!out.includes("orphan.ts"), "orphan-only line dropped");
  assert.ok(out.includes("src/kept.ts:42"), "kept reference intact");
});

test("dropUnreferencedPathLineRefs: empty inline keys drop everything", () => {
  // When the review has zero inline comments, the
  // summary must not reference any path:line. The
  // function drops every such reference so a
  // narrative-only review reads cleanly.
  const body = "## TL;DR\n\nSee `src/foo.ts:42` and `src/bar.ts:7`.";
  const out = dropUnreferencedPathLineRefs(body, new Set());
  assert.ok(!out.includes(":42"));
  assert.ok(!out.includes(":7"));
  assert.ok(out.includes("## TL;DR"), "prose survives");
});

test("postReview head marker contract (matches receiver regex)", () => {
  for (const sha of [
    "87bcc09abcdef0123456789abcdef0123456789",
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  ]) {
    const marker = `<!-- boop-head-sha: ${sha} -->`;
    assert.match(marker, /^<!--\s*boop-head-sha:\s*[0-9a-f]{7,64}\s*-->$/);
    assert.equal(marker.replace(/<!--\s*boop-head-sha:\s*([0-9a-f]{7,64})\s*-->/, "$1"), sha);
  }
});

// --- postReview QUB-103 idempotency ------------------------------------

test("postReview carries the per-run review-id marker (QUB-103)", async () => {
  // QUB-103: every summary comment embeds the run id (BOOP_REVIEW_ID
  // locally, the Job name in K8s). The marker lets postReview find
  // the existing summary on retry and PATCH it instead of
  // double-posting. The marker is hidden HTML (renders as nothing in
  // the markdown view) and survives the GitHub API verbatim.
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, "body", 1, "high", ctx);
  assert.match(
    captured.body,
    /<!-- boop-review-id: test-review-uuid -->/,
    "summary body must carry the per-run review-id marker",
  );
});

test("postReview PATCHes existing summary when matching review-id is found (QUB-103)", async () => {
  // Headline QUB-103 dedup path: a prior run (or a sibling pod)
  // posted a summary with this run's review-id marker. The next
  // call must PATCH it in place, not create a second comment.
  // Without this, a pod kill mid-run would produce duplicate
  // summary comments on the PR.
  let updatedCommentId;
  let createCalls = 0;
  const octokit = makeFakeOctokit({
    listComments: async () => ({
      data: [
        // Older, unrelated summary (different review id) — not a
        // match.
        { id: 900, body: "old summary\n<!-- boop-review-id: other-run -->\n<!-- boop-head-sha: aaaa -->\n" },
        // The current run's prior summary — match by review-id.
        { id: 123, body: "prior summary\n<!-- boop-review-id: test-review-uuid -->\n<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->\n" },
      ],
    }),
    updateComment: async (args) => {
      updatedCommentId = args.comment_id;
      return { data: {} };
    },
    createComment: async () => { createCalls++; return { data: { id: 999 } }; },
  });
  const log = recordingLogger();
  await postReview(octokit, "new summary body", 1, "high", ctx, log);
  assert.equal(updatedCommentId, 123, "must PATCH the matching comment, not create a new one");
  assert.equal(createCalls, 0, "no createComment call when a match exists");
  assert.ok(
    log.out.some((l) => /patched existing summary comment/.test(l.msg)),
    "expected a 'patched' log entry",
  );
});

test("postReview falls back to head-SHA match when no review-id match (QUB-103 / pre-QUB-103 summaries)", async () => {
  // Pre-QUB-103 summaries don't carry the review-id marker. The
  // dedup must still work via the head-SHA marker so an upgrade
  // from an older runner doesn't suddenly start posting
  // duplicates. The match is the most recent (last in the
  // chronological list) comment whose body contains the head
  // SHA — not just any matching comment.
  let updatedCommentId;
  const octokit = makeFakeOctokit({
    listComments: async () => ({
      data: [
        { id: 800, body: "old\n<!-- boop-head-sha: aaaa1111 -->\n" },
        // Match by head-SHA only (older form, no review-id).
        { id: 456, body: "older summary\n<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->\n" },
      ],
    }),
    updateComment: async (args) => {
      updatedCommentId = args.comment_id;
      return { data: {} };
    },
    createComment: async () => { throw new Error("must not create when head-SHA match exists"); },
  });
  await postReview(octokit, "body", 1, "high", ctx);
  assert.equal(updatedCommentId, 456, "must PATCH the head-SHA-matched comment");
});

test("postReview picks the most recent match across pagination (QUB-103)", async () => {
  // GitHub returns comments oldest-first. A duplicated
  // (head-SHA-matching) summary on an earlier page should NOT
  // win over a newer one on a later page. The dedup walks the
  // whole pagination and returns the highest index. Without
  // this, a partially-completed retry could PATCH the older
  // duplicate and leave the newer one stale.
  let updatedCommentId;
  const octokit = makeFakeOctokit({
    listComments: async (args) => {
      if (args.page === 1) {
        // First page is full (100 items, signals more pages).
        // The match on this page is older (id 111).
        const filler = Array.from({ length: 99 }, (_, i) => ({
          id: 1000 + i,
          body: "filler\n",
        }));
        return {
          data: [
            { id: 111, body: "older\n<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->\n" },
            ...filler,
          ],
        };
      }
      // Page 2 — fewer items (last page). The match here is
      // newer (id 222); the dedup must pick it.
      return {
        data: [
          { id: 222, body: "newer\n<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->\n" },
        ],
      };
    },
    updateComment: async (args) => {
      updatedCommentId = args.comment_id;
      return { data: {} };
    },
    createComment: async () => { throw new Error("must not create when match exists"); },
  });
  await postReview(octokit, "body", 1, "high", ctx);
  assert.equal(updatedCommentId, 222, "must PATCH the most recent match");
});

test("postReview creates a fresh summary when no existing marker matches (QUB-103)", async () => {
  // No prior comment carries the review-id or head-SHA marker.
  // The runner posts a fresh comment. This is the first-run
  // happy path; the test pins that the dedup machinery doesn't
  // accidentally skip the create.
  let createCalls = 0;
  let updateCalls = 0;
  const octokit = makeFakeOctokit({
    listComments: async () => ({
      data: [
        // Different head SHA — not a match.
        { id: 999, body: "prior run on a different commit\n<!-- boop-head-sha: deadbeef00000000 -->\n" },
      ],
    }),
    createComment: async () => { createCalls++; return { data: { id: 555 } }; },
    updateComment: async () => { updateCalls++; return { data: {} }; },
  });
  const log = recordingLogger();
  await postReview(octokit, "body", 1, "high", ctx, log);
  assert.equal(createCalls, 1, "must createComment when no match exists");
  assert.equal(updateCalls, 0, "must not updateComment when no match exists");
  assert.ok(log.out.some((l) => /created summary comment/.test(l.msg)));
});

test("postReview falls back to a fresh POST when the listing throws 502 (QUB-103)", async () => {
  // The dedup is best-effort. A 502 on listComments cannot cost
  // the run — postReview swallows the listing error and posts
  // fresh. Worst case is a duplicate summary (caught by the
  // workflow-state abort path on the next pod).
  let createCalls = 0;
  const octokit = makeFakeOctokit({
    listComments: async () => { throw new Error("502 Bad Gateway"); },
    createComment: async () => { createCalls++; return { data: { id: 555 } }; },
  });
  const log = recordingLogger();
  await postReview(octokit, "body", 1, "high", ctx, log);
  assert.equal(createCalls, 1, "must fall back to createComment when list fails");
  assert.ok(
    log.out.some((l) => /list existing summary comments failed/.test(l.msg)),
    "expected a 'list failed' log entry",
  );
});

test("postReview head marker is preserved alongside the review-id marker (QUB-103)", async () => {
  // Both markers must land in the comment body. The receiver's
  // priorReviewHeadSHARegex still parses the head SHA; the
  // review-id marker is additive, not a replacement. Removing
  // the head-SHA marker would silently break the receiver's
  // re-review diffing (priorReviewHeadSHARegex depends on it).
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, "body", 1, "high", ctx);
  assert.match(captured.body, /<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->/);
  assert.match(captured.body, /<!-- boop-review-id: test-review-uuid -->/);
});

// --- postInlineComments ------------------------------------------------

test("postInlineComments posts each comment in parallel", async () => {
  const order = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const octokit = makeFakeOctokit({
    createReviewComment: async (args) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      order.push(args.path);
      return { data: {} };
    },
  });
  const log = recordingLogger();
  await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "x" },
      { path: "b.ts", line: 2, body: "y" },
      { path: "c.ts", line: 3, body: "z" },
    ],
    ctx,
    log,
  );
  assert.deepEqual(order.sort(compareCodeUnit), ["a.ts", "b.ts", "c.ts"]);
  assert.ok(maxInFlight >= 2, `expected concurrent invocations, got max=${maxInFlight}`);
  assert.ok(log.out.some((l) => /posted 3\/3 inline comments/.test(l.msg)));
});

test("postInlineComments keeps going on individual failures", async () => {
  const octokit = makeFakeOctokit({
    createReviewComment: async (args) => {
      if (args.path === "b.ts") throw new Error("rate-limited");
      return { data: {} };
    },
  });
  const log = recordingLogger();
  await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "x" },
      { path: "b.ts", line: 2, body: "y" },
      { path: "c.ts", line: 3, body: "z" },
    ],
    ctx,
    log,
  );
  assert.ok(log.out.some((l) => /posted 2\/3/.test(l.msg)));
  assert.ok(log.out.some((l) => l.level === "ERROR" && /failed to post inline comment/.test(l.msg)));
});

test("postInlineComments returns landed counts, not just keys", async () => {
  // The status-comment checklist's "Post inline findings" row
  // renders from these — "N posted" must reflect landed
  // comments, not attempted ones.
  const octokit = makeFakeOctokit({
    createReviewComment: async (args) => {
      if (args.path === "b.ts") throw new Error("rate-limited");
      return { data: {} };
    },
  });
  const result = await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "x" },
      { path: "b.ts", line: 2, body: "y" },
      { path: "c.ts", line: 3, body: "z" },
    ],
    ctx,
    recordingLogger(),
  );
  assert.equal(result.posted, 2);
  assert.equal(result.skipped, 0);
  assert.equal(result.attempted, 3);
  // keys still carries every comment (posted + attempted) for
  // the placement check.
  assert.equal(result.keys.size, 3);
});

test("postInlineComments returns narrator id → comment id for fresh and skipped comments (BOOP-437)", async () => {
  // The receiver's thread map joins the findings batch's
  // posted_comment_id against the GraphQL thread listing. This pins
  // the runner half of that join: a freshly posted comment carries
  // the created REST id; a dedup-skipped comment carries the
  // EXISTING comment's id (the thread a prior run posted is the one
  // a later run's fixed verdict resolves); a failed post and an
  // unanchorable comment carry nothing at all.
  const { appendInlineKeyMarker, inlineKeyForComment } = await import(
    "./github/markers.ts"
  );
  const dupKey = inlineKeyForComment({ path: "b.ts", line: 2, body: "y" });
  const octokit = makeFakeOctokit({
    listReviewComments: async () => ({
      data: [{ id: 555, body: appendInlineKeyMarker("y", dupKey) }],
    }),
    createReviewComment: async (args) => {
      if (args.path === "c.ts") throw new Error("rate-limited");
      return { data: { id: args.path === "a.ts" ? 777 : 888 } };
    },
  });
  const result = await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "x", narratorId: "B1" },
      // The skipped side carries a raw tag on purpose: a dedup-skipped
      // comment contributes the EXISTING comment's id, and that must
      // normalize to the canonical key just like a fresh post does.
      { path: "b.ts", line: 2, body: "y", narratorId: "f-2" },
      { path: "c.ts", line: 3, body: "z", narratorId: "O3" },
      { path: "d.ts", line: 0, body: "unanchorable", narratorId: "I4" },
    ],
    ctx,
    recordingLogger(),
  );
  assert.equal(result.commentIds.get("B1"), 777, "fresh post carries the created id");
  assert.equal(result.commentIds.get("F2"), 555, "skipped inline's raw tag normalizes to the canonical key");
  assert.ok(!result.commentIds.has("f-2"), "the skipped side's raw tag is not a second key");
  assert.ok(!result.commentIds.has("O3"), "a failed post carries no id");
  assert.ok(!result.commentIds.has("I4"), "an unanchorable comment carries no id");
  assert.equal(result.posted, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.attempted, 4);
});

test("postInlineComments keeps the comment landed but idless when GitHub answers without an id (BOOP-437 F2)", async () => {
  // F2: reverting the null-safe extraction to `created.data.id` throws
  // on this payload instead of answering null — the suite must notice
  // the revert. The comment LANDED, so the checklist still counts it;
  // the thread map ships nothing for it.
  const octokit = makeFakeOctokit({
    createReviewComment: async () => ({}),
  });
  const result = await postInlineComments(
    octokit,
    [{ path: "a.ts", line: 1, body: "x", narratorId: "B1" }],
    ctx,
    recordingLogger(),
  );
  assert.equal(result.posted, 1, "the comment landed even without an id");
  assert.ok(!result.commentIds.has("B1"), "no id, no thread-map entry");
});

test("postInlineComments normalizes raw narrator tags into the commentIds join (BOOP-437)", async () => {
  // commentIds is the join key attachFindingCommentIds reads; that
  // half normalizes to `B1`. Keying the map by the raw tag would let a
  // lowercase or dashed narrator tag post fine and then miss silently,
  // shipping no posted_comment_id and caching no thread.
  const octokit = makeFakeOctokit({
    createReviewComment: async (args) => ({
      data: { id: args.path === "a.ts" ? 777 : 888 },
    }),
  });
  const result = await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "x", narratorId: "b1" },
      { path: "b.ts", line: 2, body: "y", narratorId: "B-2" },
    ],
    ctx,
    recordingLogger(),
  );
  assert.equal(result.commentIds.get("B1"), 777, "a lowercase tag lands under the canonical key");
  assert.equal(result.commentIds.get("B2"), 888, "a dashed tag lands under the canonical key");
  assert.ok(!result.commentIds.has("b1"), "the raw tag is not a second key");
});

test("postInlineComments leaves an untagged legacy inline out of the commentIds join (BOOP-437)", async () => {
  // The legacy untagged shape still posts and still counts as landed;
  // it names no canonical finding, so there is no key to join on. The
  // finding then ships without posted_comment_id and its thread is not
  // cached — accepted, not accidental. Positional correlation belongs
  // to the reconciler's summary path, not this join.
  const octokit = makeFakeOctokit({
    createReviewComment: async () => ({ data: { id: 999 } }),
  });
  const result = await postInlineComments(
    octokit,
    [{ path: "a.ts", line: 1, body: "x" }],
    ctx,
    recordingLogger(),
  );
  assert.equal(result.posted, 1);
  assert.equal(result.commentIds.size, 0);
});

test("postInlineComments omits a landed comment whose payload carries no id (BOOP-437)", async () => {
  // Octokit's create response can arrive without a numeric id. The
  // post still counts as landed, but there is no join key — the
  // receiver must see no posted_comment_id rather than a wrong one.
  const octokit = makeFakeOctokit({
    createReviewComment: async () => ({ data: {} }),
  });
  const result = await postInlineComments(
    octokit,
    [{ path: "a.ts", line: 1, body: "x", narratorId: "B1" }],
    ctx,
    recordingLogger(),
  );
  assert.equal(result.posted, 1);
  assert.equal(result.commentIds.size, 0);
});

test("postInlineComments posts a multi-line snippet as start_line..line (BOOP-438)", async () => {
  const posted: Array<{ line?: number; start_line?: number; start_side?: string; side?: string }> = [];
  const octokit = makeFakeOctokit({
    createReviewComment: async (args) => {
      posted.push(args as { line?: number; start_line?: number; start_side?: string; side?: string });
      return { data: {} };
    },
  });
  await postInlineComments(
    octokit,
    [{ path: "a.ts", line: 12, endLine: 14, body: "spans a block" }],
    ctx,
    recordingLogger(),
  );
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.start_line, 12);
  assert.equal(posted[0]!.line, 14);
  assert.equal(posted[0]!.start_side, "RIGHT");
  assert.equal(posted[0]!.side, "RIGHT");
});

test("postInlineComments posts a single-line anchor without start_line (BOOP-438)", async () => {
  const posted: Array<{ start_line?: number; line?: number }> = [];
  const octokit = makeFakeOctokit({
    createReviewComment: async (args) => {
      posted.push(args as { start_line?: number; line?: number });
      return { data: {} };
    },
  });
  await postInlineComments(
    octokit,
    [{ path: "a.ts", line: 12, endLine: 12, body: "one line" }],
    ctx,
    recordingLogger(),
  );
  assert.equal(posted[0]!.start_line, undefined);
  assert.equal(posted[0]!.line, 12);
});

test("postInlineComments skips unanchored comments (line 0) and reports them (BOOP-438)", async () => {
  // An unanchorable finding is posted as summary-only; it must never
  // reach GitHub as an inline at line 0 (a 422 or an accidental line 1).
  const posted: Array<{ line?: number }> = [];
  const octokit = makeFakeOctokit({
    createReviewComment: async (args) => {
      posted.push(args as { line?: number });
      return { data: {} };
    },
  });
  const result = await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "x" },
      { path: "b.ts", line: 0, body: "unanchored" },
      { path: "c.ts", line: 3, body: "z" },
    ],
    ctx,
    recordingLogger(),
  );
  assert.equal(posted.length, 2);
  assert.ok(posted.every((a) => (a.line ?? 0) > 0), "no inline posts at line <= 0");
  assert.equal(result.posted, 2);
  assert.equal(result.unanchored, 1);
  assert.equal(result.attempted, 3);
});

test("postInlineComments counts skipped duplicates in the result", async () => {
  // QUB-103 dedup: the duplicate candidate is skipped, not
  // posted. The result must say posted=2, skipped=1 — the
  // checklist's "N posted" renders from that.
  const octokit = makeFakeOctokit({
    listReviewComments: async () => {
      const hashAlpha = await shaShort("alpha");
      return {
        data: [
          { id: 100, body: `old\n<!-- boop-inline: a.ts:1:${hashAlpha} -->\n` },
        ],
      };
    },
    createReviewComment: async () => ({ data: {} }),
  });
  const result = await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "alpha" },
      { path: "b.ts", line: 2, body: "beta" },
      { path: "c.ts", line: 3, body: "gamma" },
    ],
    ctx,
    recordingLogger(),
  );
  assert.equal(result.posted, 2);
  assert.equal(result.skipped, 1);
  assert.equal(result.attempted, 3);
  // keys still includes the skipped comment (it exists on the PR).
  assert.equal(result.keys.size, 3);
});

test("postInlineComments does nothing on empty list", async () => {
  const octokit = makeFakeOctokit();
  const log = recordingLogger();
  await postInlineComments(octokit, [], ctx, log);
  assert.equal(log.out.filter((l) => /inline/.test(l.msg)).length, 0);
});

// --- postInlineComments QUB-103 idempotency -----------------------------

test("postInlineComments appends the inline-key marker to every body (QUB-103)", async () => {
  // Each posted body must carry the deterministic
  // `<!-- boop-inline: <path>:<line>:<hash> -->` marker. The
  // marker survives the GitHub API verbatim; on a retry the
  // runner reads the existing review comments' markers to
  // detect duplicates. Without the marker on every body, a
  // re-run cannot tell a posted comment from a candidate.
  const postedBodies = [];
  const octokit = makeFakeOctokit({
    createReviewComment: async (args) => {
      postedBodies.push({ path: args.path, line: args.line, body: args.body });
      return { data: {} };
    },
  });
  await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "alpha" },
      { path: "b.ts", line: 2, body: "beta" },
    ],
    ctx,
    recordingLogger(),
  );
  for (const p of postedBodies) {
    assert.match(
      p.body,
      new RegExp(`<!-- boop-inline: ${p.path}:${p.line}:[0-9a-f]{16} -->`),
      `body for ${p.path}:${p.line} must carry the inline-key marker`,
    );
    // The current run's review id rides on every inline so cleanup
    // can recognize its own threads (the #668 regression guard).
    assert.match(
      p.body,
      /<!-- boop-review-id: test-review-uuid -->/,
      `body for ${p.path}:${p.line} must carry the review-id marker`,
    );
  }
});

test("postInlineComments skips posting when a candidate key already exists (QUB-103)", async () => {
  // Headline QUB-103 dedup path: a prior run (or sibling pod)
  // already posted a comment whose body carries the
  // `<!-- boop-inline: ... -->` marker for one of the
  // candidates. The next call must NOT post a duplicate. The
  // dedup is by (path, line, body-hash) — a comment at a
  // different body content posts normally.
  const posted = [];
  const octokit = makeFakeOctokit({
    listReviewComments: async () => {
      // Compute the same key the runner would compute for the
      // candidate `a.ts:1:"alpha"` body, and seed it into the
      // existing set. The other two candidates (`b.ts:2:"beta"`
      // and `c.ts:3:"gamma"`) are not in the existing set.
      const hashAlpha = await shaShort("alpha");
      return {
        data: [
          { id: 100, body: `old\n<!-- boop-inline: a.ts:1:${hashAlpha} -->\n` },
        ],
      };
    },
    createReviewComment: async (args) => {
      posted.push({ path: args.path, line: args.line });
      return { data: {} };
    },
  });
  const log = recordingLogger();
  await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "alpha" },
      { path: "b.ts", line: 2, body: "beta" },
      { path: "c.ts", line: 3, body: "gamma" },
    ],
    ctx,
    log,
  );
  // Only the two non-duplicate candidates were posted.
  assert.deepEqual(posted.map((p) => p.path).sort(compareCodeUnit), ["b.ts", "c.ts"]);
  // The log mentions the skip count.
  assert.ok(
    log.out.some((l) => /skipped 1\/3 inline comments \(already posted\)/.test(l.msg)),
    "expected a skip-count log entry",
  );
  assert.ok(
    log.out.some((l) => /posted 2\/3 inline comments \(1 skipped as duplicates\)/.test(l.msg)),
    "expected the summary log to include the duplicate count",
  );
});

test("postInlineComments posts all when no existing keys match (QUB-103)", async () => {
  // No existing review comments on the PR. Every candidate
  // posts. Pins the happy path: the dedup machinery doesn't
  // accidentally skip everything.
  const posted = [];
  const octokit = makeFakeOctokit({
    listReviewComments: async () => ({ data: [] }),
    createReviewComment: async (args) => {
      posted.push({ path: args.path });
      return { data: {} };
    },
  });
  const log = recordingLogger();
  await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "x" },
      { path: "b.ts", line: 2, body: "y" },
    ],
    ctx,
    log,
  );
  assert.equal(posted.length, 2);
  assert.ok(log.out.some((l) => /posted 2\/2 inline comments/.test(l.msg)));
  // No skip line on the all-fresh path.
  assert.ok(
    !log.out.some((l) => /skipped/.test(l.msg)),
    "no 'skipped' log on the all-fresh path",
  );
});

test("postInlineComments falls back to posting all when the listing throws 502 (QUB-103)", async () => {
  // The dedup is best-effort. A 502 on listReviewComments
  // cannot cost the run — the runner logs and posts every
  // candidate. Worst case is duplicate inline threads (the
  // receiver's CountPriorReviews / operator cleanup catches
  // them).
  const posted = [];
  const octokit = makeFakeOctokit({
    listReviewComments: async () => { throw new Error("502 Bad Gateway"); },
    createReviewComment: async (args) => {
      posted.push({ path: args.path });
      return { data: {} };
    },
  });
  const log = recordingLogger();
  await postInlineComments(
    octokit,
    [
      { path: "a.ts", line: 1, body: "x" },
      { path: "b.ts", line: 2, body: "y" },
    ],
    ctx,
    log,
  );
  assert.equal(posted.length, 2, "must post all candidates when list fails");
  assert.ok(
    log.out.some((l) => /list existing inline comments failed; proceeding without dedup/.test(l.msg)),
    "expected a 'list failed' log entry",
  );
});

test("postInlineComments treats distinct body content at the same line as distinct keys (QUB-103)", async () => {
  // The key includes a hash of the body, so two distinct
  // findings at the same (path, line) — e.g. security + style
  // — dedupe separately. Without the body hash, the runner
  // would treat them as the same comment and silently drop
  // the second.
  const posted = [];
  const octokit = makeFakeOctokit({
    listReviewComments: async () => {
      const hashA = await shaShort("finding A");
      return {
        data: [{ id: 100, body: `old\n<!-- boop-inline: a.ts:1:${hashA} -->\n` }],
      };
    },
    createReviewComment: async (args) => {
      posted.push(args.body);
      return { data: {} };
    },
  });
  await postInlineComments(
    octokit,
    [
      // Same path:line, different body — should NOT be skipped.
      { path: "a.ts", line: 1, body: "finding B (distinct content)" },
    ],
    ctx,
    recordingLogger(),
  );
  assert.equal(posted.length, 1, "distinct body content at the same line still posts");
  // The body hash is different from the existing one.
  assert.ok(/finding B/.test(posted[0]));
});

// --- direct unit tests for the QUB-103 helpers ------------------------
//
// These pin the inline-key shape and the marker format. They
// ride on the now-exported helpers in github.ts so a future
// change to the hash algorithm, separator, or marker prefix
// surfaces here rather than only as a downstream dedup miss
// (which is invisible until a retry actually fires).

test("inlineKeyForComment produces a deterministic <path>:<line>:<hash> key", () => {
  // The shape is part of the dedup contract — a future
  // change to the separator or hash length would silently
  // change which inline comments dedupe together. The regex
  // pins the visible structure.
  const k = inlineKeyForComment({ path: "src/a.ts", line: 10, body: "alpha" });
  assert.match(k, /^src\/a\.ts:10:[0-9a-f]{16}$/);
  // Determinism: same input -> same key. The runner relies
  // on this for the dedup to work across pod retries.
  const k2 = inlineKeyForComment({ path: "src/a.ts", line: 10, body: "alpha" });
  assert.equal(k, k2);
});

test("inlineKeyForComment distinguishes body content at the same (path, line)", () => {
  // Two findings at the same (path, line) with different
  // bodies (e.g. security + style) must yield distinct
  // keys. The body hash captures the content; the (path,
  // line) prefix alone is not enough.
  const a = inlineKeyForComment({ path: "src/a.ts", line: 1, body: "finding A" });
  const b = inlineKeyForComment({ path: "src/a.ts", line: 1, body: "finding B" });
  assert.notEqual(a, b, "distinct body content must yield distinct keys");
});

test("inlineKeyForComment distinguishes (path, line) at the same body content", () => {
  // Same body content at different (path, line) tuples
  // must yield distinct keys. The dedup is per-tuple, not
  // per-body alone.
  const a = inlineKeyForComment({ path: "src/a.ts", line: 1, body: "finding" });
  const b = inlineKeyForComment({ path: "src/b.ts", line: 1, body: "finding" });
  assert.notEqual(a, b, "distinct (path, line) must yield distinct keys");
});

test("inlineKeyForComment handles missing/empty body content safely", () => {
  // Defensive: a malformed `c.body` (undefined, null, "")
  // must not crash the helper. The runner receives
  // `{ path, line, body }` shapes from the narrator; a
  // future change there shouldn't be able to break the
  // dedup helper. The expected output collapses to
  // `<path>:<line>:<hash-of-empty>` so a synthetic
  // candidate with no body still gets a deterministic key.
  const k1 = inlineKeyForComment({ path: "x.ts", line: 1 });
  const k2 = inlineKeyForComment({ path: "x.ts", line: 1, body: "" });
  const k3 = inlineKeyForComment({ path: "x.ts", line: 1, body: null });
  assert.equal(k1, k2);
  assert.equal(k2, k3);
  assert.match(k1, /^x\.ts:1:[0-9a-f]{16}$/);
});

test("appendInlineKeyMarker appends the marker with a single newline separator (no trailing-newline body)", () => {
  // Body without trailing newline: separator is two newlines
  // so the marker reads as its own paragraph in the rendered
  // markdown. The marker survives the API as HTML comments.
  const out = appendInlineKeyMarker("review body", "src/a.ts:1:abc123");
  assert.equal(out, "review body\n\n<!-- boop-inline: src/a.ts:1:abc123 -->");
});

test("appendInlineKeyMarker collapses the separator to one newline when the body already ends with a newline", () => {
  // Body with trailing newline: the separator picks \n (not
  // \n\n) so the result is two newlines between content and
  // marker (one from the body, one from the separator). The
  // marker reads as its own paragraph in the rendered
  // markdown without piling up blank lines.
  const out = appendInlineKeyMarker("review body\n", "src/a.ts:1:abc123");
  assert.equal(out, "review body\n\n<!-- boop-inline: src/a.ts:1:abc123 -->");
});

test("appendInlineKeyMarker handles empty and null bodies", () => {
  // Empty body: same shape as the no-trailing-newline path
  // (an empty string doesn't end with a newline, so the
  // separator is \n\n). The marker still parses back via
  // parseInlineKey.
  const out1 = appendInlineKeyMarker("", "src/a.ts:1:abc123");
  assert.equal(out1, "\n\n<!-- boop-inline: src/a.ts:1:abc123 -->");
  // null body: same path (coerced to "" via ??).
  const out2 = appendInlineKeyMarker(null, "src/a.ts:1:abc123");
  assert.equal(out2, "\n\n<!-- boop-inline: src/a.ts:1:abc123 -->");
});

test("parseInlineKey extracts the inline key from a marked body", () => {
  // The happy path. The runner calls this on every review
  // comment when computing the existing-keys set for dedup;
  // a parse failure here would silently let duplicates slip
  // through.
  const body = "review body\n\n<!-- boop-inline: src/a.ts:10:abc123def4567890 -->\n";
  assert.equal(parseInlineKey(body), "src/a.ts:10:abc123def4567890");
});

test("parseInlineKey uses lastIndexOf to handle bodies that contain the literal marker text", () => {
  // A review body can legitimately contain the literal
  // `<!-- boop-inline:` text (e.g. quoting docs, JSON
  // samples). The runner takes the *trailing* marker — the
  // one this run appended — so the parse key matches the
  // key the runner just generated. Without lastIndexOf, an
  // earlier literal would win and the dedup would be wrong.
  const body =
    "review body\n\n" +
    "Note: see `<!-- boop-inline: doc-example -->` in docs.\n\n" +
    "<!-- boop-inline: src/a.ts:10:abc123def4567890 -->\n";
  assert.equal(
    parseInlineKey(body),
    "src/a.ts:10:abc123def4567890",
    "expected the trailing marker, not the literal-quoted earlier one",
  );
});

test("parseInlineKey returns null on missing / empty / malformed bodies", () => {
  // No marker at all -> null (the dedup treats absent as
  // not-present, not as a parse error). Empty / null bodies
  // are short-circuit null returns. A body with the open
  // marker but no close -> null (a half-written marker
  // should not be mistaken for a real one).
  assert.equal(parseInlineKey(null), null);
  assert.equal(parseInlineKey(""), null);
  assert.equal(parseInlineKey("plain body, no marker"), null);
  assert.equal(parseInlineKey("<!-- boop-inline: still-open"), null);
});

test("inlineKeyForComment + appendInlineKeyMarker + parseInlineKey round-trip", () => {
  // The end-to-end round-trip the dedup machinery depends
  // on: a key computed from (path, line, body) is appended
  // to the body, and parseInlineKey recovers the same key.
  // Any divergence between the three helpers breaks the
  // dedup silently.
  const cases = [
    { path: "src/a.ts", line: 10, body: "finding" },
    { path: "src/b.ts", line: 999, body: "x".repeat(1000) },
    { path: "weird/path with spaces.ts", line: 1, body: "" },
  ];
  for (const c of cases) {
    const key = inlineKeyForComment(c);
    const body = appendInlineKeyMarker(c.body, key);
    assert.equal(
      parseInlineKey(body),
      key,
      `round-trip mismatch for ${JSON.stringify(c)}`,
    );
  }
});

// --- listExistingInlineComments (direct test) -------------------------

test("listExistingInlineComments walks pagination and aggregates key → comment id (QUB-103, BOOP-437)", async () => {
  // Headline reviewer concern: the cross-page
  // `listReviewComments` pagination shape was tested
  // indirectly via postInlineComments. This test pins the
  // pagination contract on the underlying helper: page 1
  // returns a full page (signals "more pages"), page 2
  // returns fewer items (signals "end of list"), and the
  // helper aggregates keys across both pages.
  //
  // The seed keys span two pages so a bug that breaks
  // after page 1 (e.g. a missing `page++`) would surface
  // as a missing key.
  const { createHash } = await import("node:crypto");
  const hashA = createHash("sha256").update("alpha").digest("hex").slice(0, 16);
  const hashB = createHash("sha256").update("beta").digest("hex").slice(0, 16);
  const hashC = createHash("sha256").update("gamma").digest("hex").slice(0, 16);
  const octokit = makeFakeOctokit({
    listReviewComments: async (args) => {
      if (args.page === 1) {
        // First page is full (100 items) — signals more
        // pages. The key for "alpha" lives here. The 99
        // fillers have no marker; the helper skips them.
        return {
          data: [
            { id: 1, body: `alpha\n<!-- boop-inline: src/a.ts:1:${hashA} -->\n` },
            ...Array.from({ length: 99 }, (_, i) => ({
              id: 100 + i,
              body: `filler-${i}\n`,
            })),
          ],
        };
      }
      // Page 2: last page (fewer items, signals end).
      // Two more keys live here.
      return {
        data: [
          { id: 200, body: `beta\n<!-- boop-inline: src/b.ts:2:${hashB} -->\n` },
          { id: 201, body: `gamma\n<!-- boop-inline: src/c.ts:3:${hashC} -->\n` },
        ],
      };
    },
  });
  const byKey = await listExistingInlineComments(octokit, ctx);
  // All three keys are present despite the pagination.
  assert.equal(byKey.size, 3);
  assert.ok(byKey.has(`src/a.ts:1:${hashA}`));
  assert.ok(byKey.has(`src/b.ts:2:${hashB}`));
  assert.ok(byKey.has(`src/c.ts:3:${hashC}`));
  // BOOP-437: each key carries its comment's REST id — the join key
  // the receiver's thread map needs for a dedup-skipped inline (the
  // thread a later run's fixed verdict resolves).
  assert.equal(byKey.get(`src/a.ts:1:${hashA}`), 1);
  assert.equal(byKey.get(`src/b.ts:2:${hashB}`), 200);
  assert.equal(byKey.get(`src/c.ts:3:${hashC}`), 201);
  // The helper actually paginated (otherwise the keys
  // beyond page 1 would be missing). The makeFakeOctokit
  // helper records each call as a { listReviewComments: args }
  // element in octokit.calls, so filter for them.
  const listCalls = octokit.calls
    .map((c) => c.listReviewComments)
    .filter(Boolean);
  assert.ok(
    listCalls.length >= 2,
    `expected at least 2 pagination calls, got ${listCalls.length}`,
  );
  assert.equal(listCalls[0].page, 1);
  assert.equal(listCalls[1].page, 2);
  // The page-2 call carried per_page=100 (consistent with
  // the per_page=100 used elsewhere in the dedup code
  // path). A future change to the page size would surface
  // here.
  assert.equal(listCalls[0].per_page, 100);
});

test("listExistingInlineComments returns an empty map when the page returns no items", async () => {
  // Counter-test: an empty first page terminates the
  // pagination immediately. Without an early break the
  // helper would loop on a `page++` that never sees a
  // result.
  const octokit = makeFakeOctokit({
    listReviewComments: async () => ({ data: [] }),
  });
  const byKey = await listExistingInlineComments(octokit, ctx);
  assert.equal(byKey.size, 0);
  const listCalls = octokit.calls
    .map((c) => c.listReviewComments)
    .filter(Boolean);
  assert.equal(listCalls.length, 1);
});

test("listExistingInlineComments keeps the latest comment's id for duplicate keys", async () => {
  // The same inline key can appear more than once in the
  // listing (e.g. a bot retry that double-posted the
  // comment). The map must collapse duplicates — a future
  // change that returned a multi-valued collection would
  // surface as flakiness in the dedup math. The LATEST
  // sighting's id wins: it is the thread still live on the
  // PR, the one a later fixed verdict should resolve — the
  // same latest-wins rule findExistingSummaryCommentID
  // uses (BOOP-437 review #1).
  const { createHash } = await import("node:crypto");
  const hashA = createHash("sha256").update("alpha").digest("hex").slice(0, 16);
  const key = `src/a.ts:1:${hashA}`;
  const octokit = makeFakeOctokit({
    listReviewComments: async (args) => {
      if (args.page === 1) {
        // Full page so the loop continues. The same key
        // appears in two of the 100 items.
        const filler = Array.from({ length: 98 }, (_, i) => ({
          id: 100 + i,
          body: `filler\n`,
        }));
        return {
          data: [
            { id: 1, body: `alpha\n<!-- boop-inline: ${key} -->\n` },
            { id: 2, body: `alpha again\n<!-- boop-inline: ${key} -->\n` },
            ...filler,
          ],
        };
      }
      return { data: [] };
    },
  });
  const byKey = await listExistingInlineComments(octokit, ctx);
  assert.equal(byKey.size, 1, "duplicate keys must collapse to a single map entry");
  assert.ok(byKey.has(key));
  assert.equal(byKey.get(key), 2, "the latest sighting's comment id wins");
});

// --- helpers for the inline-key tests ----------------------------------

// shaShort mirrors the inline-key helper in github.ts
// (sha-256 truncated to 16 hex chars). Kept local to the test
// file so a future change to the helper forces both sides to
// update together — and so the test computes the same key the
// production code does, no hard-coded literal.
async function shaShort(text) {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

// --- cleanupPriorReview -----------------------------------------------

function makeScriptedFetch(scripts) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (scripts.length === 0) {
      return { ok: true, json: async () => ({}), text: async () => "" };
    }
    const next = scripts.shift();
    if (typeof next === "function") return next(url, opts);
    return next;
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

test("cleanupPriorReview resolves outdated bot threads and minimizes prior comments", async () => {
  // ctx.statusCommentId is 100 — use different ids for the prior
  // comments so they're not filtered out as the current status.
  // Promise.all launches both paginators in parallel; the order of
  // fetches is:
  //   1. fetchAllReviewThreads page 1 (1 thread)
  //   2. fetchPriorBotIssueCommentIDs page 1 (3 items, breaks — <100)
  //   3. resolveReviewThread for T1
  //   4. minimizeComment for N1
  //   5. minimizeComment for N2
  const fetchImpl = makeScriptedFetch([
    // 1. review threads page 1
    {
      ok: true,
      json: async () => ({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  { id: "T1", isResolved: false, isOutdated: true, comments: { nodes: [{ author: { login: "booppr[bot]" } }] } },
                  { id: "T2", isResolved: false, isOutdated: true, comments: { nodes: [{ author: { login: "alice" } }] } },
                  { id: "T3", isResolved: true, isOutdated: true, comments: { nodes: [{ author: { login: "booppr[bot]" } }] } },
                ],
              },
            },
          },
        },
      }),
    },
    // 2. issue comments page 1 (3 items, breaks because < 100)
    {
      ok: true,
      json: async () => ([
        { id: 1, node_id: "N1", user: { login: "booppr[bot]" } },
        { id: 2, node_id: "N2", user: { login: "booppr[bot]" } },
        { id: 3, node_id: "N3", user: { login: "alice" } },
      ]),
    },
    // 3. resolveReviewThread for T1
    {
      ok: true,
      json: async () => ({
        data: { resolveReviewThread: { thread: { id: "T1", isResolved: true } } },
      }),
    },
    // 4. minimizeComment for N1
    {
      ok: true,
      json: async () => ({
        data: { minimizeComment: { minimizedComment: { isMinimized: true } } },
      }),
    },
    // 5. minimizeComment for N2
    {
      ok: true,
      json: async () => ({
        data: { minimizeComment: { minimizedComment: { isMinimized: true } } },
      }),
    },
  ]);
  const log = recordingLogger();
  const result = await cleanupPriorReview("tok", ctx, { fetchImpl, ...log });
  assert.deepEqual(result, { resolved: 1, minimized: 2, errors: 0 });
});

test("cleanupPriorReview paginates review threads and issue comments", async () => {
  // Fetch order (observed empirically — `fetchAllReviewThreads`
  // wraps fetchImpl in an extra async hop via `graphql`, which
  // interleaves the second reviewThreads fetch AFTER the second
  // issueComments fetch):
  //   1. reviewThreads page 1 (1 thread, hasNextPage=true)
  //   2. issueComments page 1 (100 items, signals more pages)
  //   3. issueComments page 2 (empty, signals end)
  //   4. reviewThreads page 2 (1 thread, hasNextPage=false)
  //   5. resolveReviewThread for T1
  //   6. resolveReviewThread for T2
  //   7..106. minimizeComment x 100
  const fetchImpl = makeScriptedFetch([
    // 1. review threads page 1
    {
      ok: true,
      json: async () => ({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: true, endCursor: "C1" },
                nodes: [
                  { id: "T1", isResolved: false, isOutdated: true, comments: { nodes: [{ author: { login: "booppr[bot]" } }] } },
                ],
              },
            },
          },
        },
      }),
    },
    // 2. issue comments page 1 — full page of 100
    {
      ok: true,
      json: async () => {
        const arr = Array.from({ length: 100 }, (_, i) => ({
          id: 1000 + i, node_id: `N${i}`, user: { login: "booppr[bot]" },
        }));
        return arr;
      },
    },
    // 3. issue comments page 2 — empty (signals end)
    { ok: true, json: async () => [] },
    // 4. review threads page 2
    {
      ok: true,
      json: async () => ({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  { id: "T2", isResolved: false, isOutdated: true, comments: { nodes: [{ author: { login: "booppr[bot]" } }] } },
                ],
              },
            },
          },
        },
      }),
    },
    // 5. resolveReviewThread for T1
    {
      ok: true,
      json: async () => ({
        data: { resolveReviewThread: { thread: { id: "T1", isResolved: true } } },
      }),
    },
    // 6. resolveReviewThread for T2
    {
      ok: true,
      json: async () => ({
        data: { resolveReviewThread: { thread: { id: "T2", isResolved: true } } },
      }),
    },
    // 7..106. minimizeComment x 100
    ...Array.from({ length: 100 }, () => ({
      ok: true,
      json: async () => ({
        data: { minimizeComment: { minimizedComment: { isMinimized: true } } },
      }),
    })),
  ]);
  const log = recordingLogger();
  const result = await cleanupPriorReview("tok", ctx, { fetchImpl, ...log });
  assert.equal(result.resolved, 2);
  assert.equal(result.minimized, 100);
  assert.equal(result.errors, 0);
});

test("cleanupPriorReview counts errors but keeps going", async () => {
  // Fetch order:
  //   1. reviewThreads page 1
  //   2. issueComments page 1 (1 item, breaks)
  //   3. resolveReviewThread for T1 — fails
  //   4. minimizeComment for N1 — succeeds
  const fetchImpl = makeScriptedFetch([
    {
      ok: true,
      json: async () => ({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  { id: "T1", isResolved: false, isOutdated: true, comments: { nodes: [{ author: { login: "booppr[bot]" } }] } },
                ],
              },
            },
          },
        },
      }),
    },
    {
      ok: true,
      json: async () => ([
        { id: 1, node_id: "N1", user: { login: "booppr[bot]" } },
      ]),
    },
    // resolveReviewThread fails
    {
      ok: false,
      status: 500,
      text: async () => "boom",
    },
    // minimizeComment succeeds
    {
      ok: true,
      json: async () => ({
        data: { minimizeComment: { minimizedComment: { isMinimized: true } } },
      }),
    },
  ]);
  const log = recordingLogger();
  const result = await cleanupPriorReview("tok", ctx, { fetchImpl, ...log });
  assert.equal(result.resolved, 0);
  assert.equal(result.minimized, 1);
  assert.equal(result.errors, 1);
  assert.ok(log.out.some((l) => l.level === "ERROR" && /resolve failed/.test(l.msg)));
});

test("marker renderers are the single wire form", () => {
  assert.equal(renderReviewIdMarker("run-uuid"), "<!-- boop-review-id: run-uuid -->");
  assert.equal(
    renderHeadShaMarker("0123456789abcdef0123456789abcdef01234567"),
    "<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->",
  );
});

test("bodyNamesReview matches the full marker, not prose quoting the id", () => {
  // A prior comment whose prose quotes the review id or the head
  // SHA is NOT this run's artifact — cleanup must still retire it.
  // The match requires the rendered marker, close tag included.
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(bodyNamesReview(renderReviewIdMarker("run-uuid"), { reviewId: "run-uuid" }), true);
  assert.equal(bodyNamesReview(renderHeadShaMarker(sha), { headSha: sha }), true);
  assert.equal(bodyNamesReview("see run run-uuid in the logs", { reviewId: "run-uuid" }), false);
  assert.equal(
    bodyNamesReview(`the diff base is ${sha}`, { headSha: sha }),
    false,
  );
  // A marker missing its close tag is not the wire form.
  assert.equal(bodyNamesReview("<!-- boop-review-id: run-uuid", { reviewId: "run-uuid" }), false);
  // Wrong id in a real marker: not this run.
  assert.equal(bodyNamesReview("<!-- boop-review-id: other -->", { reviewId: "run-uuid" }), false);
  assert.equal(bodyNamesReview(null, { reviewId: "run-uuid" }), false);
  assert.equal(bodyNamesReview("", { reviewId: "run-uuid" }), false);
});

test("concurrent status-comment writers cannot clobber each other", async () => {
  // Two fire-and-forget checklist updates race the same comment (F3).
  // Each does getComment → updateComment; without the per-comment
  // write queue both read the same pending body and the later PATCH
  // erases the earlier row — the #678 lost-update shape. The fake
  // mirrors GitHub: every read sees the current body.
  const start = [
    "<!-- boop-checklist -->",
    "### Progress",
    "",
    ...CHECKLIST_ROWS.map((r) => `- [ ] ${r.label}`),
    "<!-- /boop-checklist -->",
  ].join("\n");
  let served = start;
  const octokit = makeFakeOctokit({
    getComment: async () => ({ data: { body: served } }),
    updateComment: async (args) => {
      served = args.body;
      return { data: {} };
    },
  });
  await Promise.all([
    updateStatusChecklist(ctx, { octokit, log: () => {}, errlog: () => {} }, { prepare: { state: "done" } }),
    updateStatusChecklist(ctx, { octokit, log: () => {}, errlog: () => {} }, { summary: { state: "done" } }),
  ]);
  assert.match(served, /- \[x\] Prepare the repository/);
  assert.match(served, /- \[x\] Post the review summary/);
});

test("a failed status write does not block the next one", async () => {
  // The queue is a sequencing tool, not an error surface: one PATCH
  // rejecting must not poison the chain for the writers behind it.
  let served = [
    "<!-- boop-checklist -->",
    "### Progress",
    "",
    ...CHECKLIST_ROWS.map((r) => `- [ ] ${r.label}`),
    "<!-- /boop-checklist -->",
  ].join("\n");
  let calls = 0;
  const octokit = makeFakeOctokit({
    getComment: async () => ({ data: { body: served } }),
    updateComment: async (args) => {
      calls++;
      if (calls === 1) throw new Error("502 from GitHub");
      served = args.body;
      return { data: {} };
    },
  });
  await updateStatusChecklist(ctx, { octokit, log: () => {}, errlog: () => {} }, { prepare: { state: "done" } });
  await updateStatusChecklist(ctx, { octokit, log: () => {}, errlog: () => {} }, { summary: { state: "done" } });
  assert.equal(calls, 2);
  assert.match(served, /- \[x\] Post the review summary/);
});

test("cleanupPriorReview never retires the current review's artifacts", async () => {
  const fetchImpl = makeScriptedFetch([
    {
      ok: true,
      json: async () => ({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  // A prior thread: cleanup may resolve it.
                  {
                    id: "T_prior",
                    isResolved: false,
                    isOutdated: true,
                    comments: {
                      nodes: [{ author: { login: "booppr[bot]" }, body: "old finding" }],
                    },
                  },
                  // This run's thread: carries the current review id.
                  {
                    id: "T_current",
                    isResolved: false,
                    isOutdated: true,
                    comments: {
                      nodes: [{
                        author: { login: "booppr[bot]" },
                        body: "new finding\n<!-- boop-review-id: test-review-uuid -->",
                      }],
                    },
                  },
                ],
              },
            },
          },
        },
      }),
    },
    {
      ok: true,
      json: async () => ([
        { id: 1, node_id: "N1", body: "prior summary", user: { login: "booppr[bot]" } },
        {
          id: 2,
          node_id: "N2",
          body: "current summary\n<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->",
          user: { login: "booppr[bot]" },
        },
        {
          id: 100,
          node_id: "N3",
          body: "current status",
          user: { login: "booppr[bot]" },
        },
      ]),
    },
    {
      ok: true,
      json: async () => ({
        data: { resolveReviewThread: { thread: { id: "T_prior", isResolved: true } } },
      }),
    },
    {
      ok: true,
      json: async () => ({
        data: { minimizeComment: { minimizedComment: { isMinimized: true } } },
      }),
    },
  ]);
  const log = recordingLogger();
  const result = await cleanupPriorReview(
    "tok",
    ctx,
    { fetchImpl, ...log },
    {
      excludeCommentIds: [ctx.statusCommentId],
      excludeReviewId: ctx.reviewId,
      excludeHeadSha: ctx.prHeadSha,
    },
  );
  assert.deepEqual(result, { resolved: 1, minimized: 1, errors: 0 });
});

test("cleanupPriorReview skips bot filter when ctx.botLogin is null", async () => {
  const noBotCtx = { ...ctx, botLogin: null };
  const fetchImpl = makeScriptedFetch([
    {
      ok: true,
      json: async () => ({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  { id: "T1", isResolved: false, isOutdated: true, comments: { nodes: [{ author: { login: "booppr[bot]" } }] } },
                ],
              },
            },
          },
        },
      }),
    },
    { ok: true, json: async () => [] },
  ]);
  const log = recordingLogger();
  const result = await cleanupPriorReview("tok", noBotCtx, { fetchImpl, ...log });
  assert.equal(result.resolved, 0);
  assert.equal(result.minimized, 0);
});

// --- workflow state read / write (QUB-92) -----------------------------

test("readWorkflowState returns the passed list from the comment body", async () => {
  const octokit = makeFakeOctokit({
    getComment: async () => ({
      data: {
        body:
          "🐾 header\n\n<!-- boop-timeline -->\n- 👃 sniffing\n<!-- boop-state: {\"passed\":[\"handshake\",\"fetch\"],\"sub\":{\"sniff\":[\"classify\"]}} -->\n",
      },
    }),
  });
  const deps = { log: () => {}, errlog: () => {} };
  const result = await readWorkflowState(octokit, ctx, deps);
  assert.deepEqual(result.passed, ["handshake", "fetch"]);
  assert.deepEqual(result.sub, { sniff: ["classify"] });
});

test("readWorkflowState returns empty state when the marker is missing", async () => {
  const octokit = makeFakeOctokit({
    getComment: async () => ({
      data: { body: "🐾 header\n\n<!-- boop-timeline -->\n" },
    }),
  });
  const deps = { log: () => {}, errlog: () => {} };
  const result = await readWorkflowState(octokit, ctx, deps);
  assert.deepEqual(result, { passed: [], sub: {} });
});

test("readWorkflowState treats malformed JSON as a fresh run", async () => {
  const octokit = makeFakeOctokit({
    getComment: async () => ({
      data: { body: "<!-- boop-state: {not-json} -->" },
    }),
  });
  const deps = { log: () => {}, errlog: () => {} };
  const result = await readWorkflowState(octokit, ctx, deps);
  assert.deepEqual(result, { passed: [], sub: {} });
});

test("readWorkflowState returns empty state when octokit is missing", async () => {
  // A test that drives the runner without a real Octokit
  // gets an empty state — same as a fresh run.
  const deps = { log: () => {}, errlog: () => {} };
  const result = await readWorkflowState(null, { ...ctx, statusCommentId: 100 }, deps);
  assert.deepEqual(result, { passed: [], sub: {} });
});

test("writeWorkflowState PATCHes the comment with the state line", async () => {
  // A fresh body (no prior state) gets the state appended.
  let captured = null;
  const octokit = makeFakeOctokit({
    getComment: async () => ({ data: { body: "header\n" } }),
    updateComment: async (args) => {
      captured = args;
      return { data: { id: 1, body: args.body } };
    },
  });
  const log = recordingLogger();
  await writeWorkflowState(
    octokit,
    ctx,
    { log: log.log, errlog: log.errlog },
    { passed: ["handshake"], sub: {} },
  );
  assert.ok(captured, "updateComment should have been called");
  assert.match(captured.body, /boop-state:.*"passed":\["handshake"\]/);
});

test("writeWorkflowState replaces the prior state line on a re-write", async () => {
  // The runner writes the state many times during a single
  // run (once per macro stage). The marker is upserted in
  // place; the rest of the comment body is preserved.
  let captured = null;
  const octokit = makeFakeOctokit({
    getComment: async () => ({
      data: {
        body:
          "header\n<!-- boop-state: {\"passed\":[\"handshake\"],\"sub\":{}} -->\n",
      },
    }),
    updateComment: async (args) => {
      captured = args;
      return { data: { id: 1, body: args.body } };
    },
  });
  await writeWorkflowState(
    octokit,
    ctx,
    { log: () => {}, errlog: () => {} },
    { passed: ["handshake", "fetch"], sub: {} },
  );
  assert.ok(captured, "updateComment should have been called");
  assert.match(captured.body, /boop-state:.*"passed":\["handshake","fetch"\]/);
  // The header is preserved.
  assert.match(captured.body, /^header\n/);
  // Only one state line (the upsert replaced the old one).
  const matches = captured.body.match(/<!-- boop-state:/g) || [];
  assert.equal(matches.length, 1);
});

test("writeWorkflowState swallows errors (best-effort)", async () => {
  // A failed PATCH does not throw; the run continues. The
  // state is best-effort — a re-trigger's state-read will see
  // the last successful write.
  const octokit = makeFakeOctokit({
    getComment: async () => { throw new Error("get failed"); },
  });
  const log = recordingLogger();
  // No throw:
  await writeWorkflowState(
    octokit,
    ctx,
    { log: log.log, errlog: log.errlog },
    { passed: ["handshake"], sub: {} },
  );
  assert.ok(
    log.out.some(
      (e) => e.level === "ERROR" && /get failed/.test(e.err || ""),
    ),
  );
});

// --- renderInitialStatusBody (QUB-99) ---------------------------------

test("renderInitialStatusBody matches the template", () => {
  // The header is pinned so a future rename of the status
  // template surfaces here (QUB-93 user-visible surface).
  // Copy contract: plain, no mascot, no timeline.
  const body = renderInitialStatusBody(ctx, {});
  assert.ok(body.startsWith("**Reviewing `0123456`** (review)"),
    "initial body must start with the template, got: " + body.slice(0, 60));
  assert.match(body, /Updates appear here/);
  assert.match(body, /- \[ \] Prepare the repository — running/);
  assert.ok(!body.includes("Triggered by"));
  assert.doesNotMatch(body, /boop-timeline/);
  assert.doesNotMatch(body, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});

test("renderInitialStatusBody renders re-review label", () => {
  const body = renderInitialStatusBody({ ...ctx, reviewNumber: 3 }, {});
  assert.ok(body.startsWith("**Reviewing `0123456`** (re-review #3)"),
    "re-review body must carry the (re-review #N) label");
});

test("renderInitialStatusBody appends Triggered by when sender is set", () => {
  const body = renderInitialStatusBody(ctx, { by: "alice" });
  assert.match(body, /Triggered by @alice/);
  assert.match(body, /\*\*Reviewing `0123456`\*\*/);
});

// --- ensureStatusComment (QUB-99) ------------------------------------

test("ensureStatusComment is a no-op when ctx.statusCommentId is set", async () => {
  // The receiver-pre-create path: the runner should NOT
  // create a second comment when the id is already known.
  // The first-call lazy-create path is the only legitimate
  // way to populate the slot.
  const octokit = makeFakeOctokit();
  const slot = { value: 555 };
  const id = await ensureStatusComment(octokit, ctx, recordingLogger(), slot, null);
  assert.equal(id, 555);
  // No createComment call.
  assert.equal(octokit.calls.length, 0);
  // Slot unchanged.
  assert.equal(slot.value, 555);
});

test("ensureStatusComment creates a new comment when id is null", async () => {
  // makeFakeOctokit's default createComment returns id 555
  // so the test can assert against a known stable id.
  const octokit = makeFakeOctokit();
  const slot = { value: null };
  const id = await ensureStatusComment(octokit, ctx, recordingLogger(), slot, "alice");
  assert.ok(typeof id === "number" && id > 0, "should return a numeric id");
  assert.equal(slot.value, id, "slot should be populated with the new id");
  // The create call carries the initial body + the triggered-by line.
  const create = octokit.calls.find((c) => c.createComment);
  assert.ok(create, "createComment was called");
  assert.ok(
    create.createComment.body.startsWith("**Reviewing `0123456`** (review)"),
    "createComment body must match the receiver template",
  );
  assert.match(create.createComment.body, /Triggered by @alice/);
});

// statusCommentFake models the one case the default fake cannot: the
// POST lands (GitHub mints an id) but the response carries no usable
// id, so a later listing is the only way back to the comment. The
// listing shows the bot as author — the runner's own comments are
// app-authored, and the lookup verifies authorship.
function statusCommentWithIdlessCreate(createResponse: unknown) {
  const posted: Array<{ id: number; body: string; user: { login: string } }> = [];
  let nextId = 900;
  const octokit = makeFakeOctokit({
    listComments: async () => ({ data: posted }),
    createComment: async (args) => {
      posted.push({ id: nextId++, body: String(args.body), user: { login: "booppr[bot]" } });
      return createResponse;
    },
  });
  return { octokit, posted };
}

test("ensureStatusComment adopts the landed comment when the response has no data (BOOP-437)", async () => {
  // The widened boundary declares `data` absent; the POST still landed.
  // Adopting its id is what stops the next postStatus from creating a
  // duplicate status comment.
  const { octokit, posted } = statusCommentWithIdlessCreate({});
  const slot: { value: number | null } = { value: null };
  const id = await ensureStatusComment(octokit, ctx, recordingLogger(), slot, "alice");
  assert.equal(id, 900, "the just-posted comment's id is adopted");
  assert.equal(slot.value, 900, "the slot carries the adopted id");
  assert.equal(posted.length, 1, "exactly one status comment landed");
  // A second call is a slot hit — no lookup, no second create.
  const callsBefore = octokit.calls.length;
  assert.equal(await ensureStatusComment(octokit, ctx, recordingLogger(), slot, "alice"), 900);
  assert.equal(octokit.calls.length, callsBefore, "a populated slot makes no further calls");
  assert.equal(posted.length, 1, "no duplicate status comment");
});

test("ensureStatusComment adopts the landed comment when data is empty (BOOP-437)", async () => {
  const { octokit, posted } = statusCommentWithIdlessCreate({ data: {} });
  const slot: { value: number | null } = { value: null };
  const id = await ensureStatusComment(octokit, ctx, recordingLogger(), slot, "alice");
  assert.equal(id, 900, "the just-posted comment's id is adopted");
  assert.equal(slot.value, 900, "the slot carries the adopted id");
  assert.equal(posted.length, 1);
});

test("ensureStatusComment adopts this run's existing status comment before creating (BOOP-437)", async () => {
  // The resumed-pod shape: the slot is gone, a prior attempt already
  // posted this run's status comment, and creating again would double
  // the header. The stable header finds it instead.
  const body = renderInitialStatusBody(ctx, { by: "alice" });
  const posted = [{ id: 777, body, user: { login: "booppr[bot]" } }];
  const octokit = makeFakeOctokit({
    listComments: async () => ({ data: posted }),
  });
  const slot: { value: number | null } = { value: null };
  const id = await ensureStatusComment(octokit, ctx, recordingLogger(), slot, "alice");
  assert.equal(id, 777, "the existing status comment is reused");
  assert.equal(slot.value, 777, "the slot carries the reused id");
  assert.ok(
    !octokit.calls.some((c) => c.createComment),
    "no duplicate status comment was posted",
  );
});

test("ensureStatusComment does not adopt a participant's quoted header (BOOP-437 F1)", async () => {
  // The header is a visible first line any participant can quote, so
  // the lookup verifies bot authorship on top of the prefix match.
  const body = renderInitialStatusBody(ctx, { by: "alice" });
  const octokit = makeFakeOctokit({
    listComments: async () => ({
      data: [{ id: 999, body, user: { login: "eve" } }],
    }),
  });
  const slot: { value: number | null } = { value: null };
  const id = await ensureStatusComment(octokit, ctx, recordingLogger(), slot, "alice");
  assert.equal(id, 555, "the bot created its own comment instead of adopting eve's");
  assert.equal(slot.value, 555);
  assert.ok(
    octokit.calls.some((c) => c.createComment),
    "a non-bot prefix match must not satisfy the lookup",
  );
});

test("ensureStatusComment fails closed when the listing is unavailable (BOOP-437 B1)", async () => {
  // A failed lookup leaves the result uncertain: creating could
  // double-post the header. The run skips the create and the next
  // postStatus retries the lookup — a healthy listing then adopts or
  // creates exactly once.
  const octokit = makeFakeOctokit({
    listComments: async () => {
      throw new Error("listing down");
    },
    createComment: async () => ({ data: { id: 123 } }),
  });
  const slot: { value: number | null } = { value: null };
  const id = await ensureStatusComment(octokit, ctx, recordingLogger(), slot, "alice");
  assert.equal(id, null);
  assert.equal(slot.value, null);
  assert.ok(
    !octokit.calls.some((c) => c.createComment),
    "an uncertain lookup must not create",
  );
});

test("ensureStatusComment reuses the slot on a second call", async () => {
  // The slot is a stable handle: the second lazy-create
  // (after the first PATCHed the comment) must NOT post a
  // second initial comment. Without this, a pipeline retry
  // would double-post the header.
  const octokit = makeFakeOctokit();
  const slot = { value: null };
  const id1 = await ensureStatusComment(octokit, ctx, recordingLogger(), slot, null);
  const id2 = await ensureStatusComment(octokit, ctx, recordingLogger(), slot, null);
  assert.equal(id1, id2);
  // Only one createComment call.
  const creates = octokit.calls.filter((c) => c.createComment);
  assert.equal(creates.length, 1, "ensureStatusComment should create at most one comment per slot");
});

test("ensureStatusComment returns null when no octokit is supplied", async () => {
  // The first postStatus can land before the handshake
  // mints the installation token (the octokit slot is null).
  // In that case the lazy-create is a no-op and postStatus
  // itself logs "skip" — no crash.
  const slot = { value: null };
  const id = await ensureStatusComment(null, ctx, recordingLogger(), slot, null);
  assert.equal(id, null);
  assert.equal(slot.value, null);
});

test("ensureStatusComment swallows create errors (best-effort)", async () => {
  const octokit = makeFakeOctokit({
    createComment: async () => { throw new Error("rate-limited"); },
  });
  const log = recordingLogger();
  const slot = { value: null };
  const id = await ensureStatusComment(octokit, ctx, log, slot, null);
  assert.equal(id, null);
  // Slot stays null so the runner can retry on the next PATCH.
  assert.equal(slot.value, null);
  assert.ok(
    log.out.some(
      (e) => e.level === "ERROR" && /rate-limited/.test(e.err || ""),
    ),
  );
});

// --- artifacts block (2026-09-16 retro, action item 2) -----------------

test("renderArtifactsBlock: empty inputs render nothing", () => {
  assert.equal(renderArtifactsBlock(null), "");
  assert.equal(renderArtifactsBlock(undefined), "");
  assert.equal(renderArtifactsBlock({}), "");
});

test("renderArtifactsBlock: renders the bundle pointers it knows", () => {
  const block = renderArtifactsBlock({
    reviewId: "62c5815c-003e-4074-bcb3-1b8a82f95f63",
    bundleDir: "/home/op/.boop/reviews/qubitquilt-boop/233/00917bf/output",
    streamsDir: "/home/op/.boop/reviews/qubitquilt-boop/233/00917bf/output/streams/62c5815c",
    lenses: ["api-surface", "scenario-walk"],
    dashboardUrl: "https://boop.example.com",
  });
  assert.match(block, /^### Artifacts/);
  assert.match(block, /run `62c5815c-003e-4074-bcb3-1b8a82f95f63`/);
  assert.match(block, /`api-surface`, `scenario-walk`/);
  assert.match(block, /Bundle: `\/home\/op\/\.boop/);
  assert.match(block, /findings\.json/);
  assert.match(block, /Streams: `\/home\/op\/\.boop.*<stage>\/<stage>\.summary\.md`/);
  // The run link lives in the footer now, not the artifacts block.
  assert.ok(!block.includes("Run:"), "the artifacts block carries no Run line");
  // The in-cluster dashboard URL must never surface in a comment.
  assert.ok(!block.includes("boop.example.com"), "internal dashboard URL must not render");
});

test("dropUnreferencedPathLineRefs: drops a location row whose reference was stripped", () => {
  // The bare-token alternative matches inside the backticks, so the
  // residue is `<sub>``</sub>`; the drop decision lives in the strip,
  // not in the caller (F3 on #684).
  const body = "- ![B1 Blocking](x) **Fix it**\n  <sub>`src/gone.ts:9`</sub>";
  const out = dropUnreferencedPathLineRefs(body, new Set());
  assert.equal(out, "- ![B1 Blocking](x) **Fix it**");
  // The same holds when keys exist but this location is not among them.
  const other = new Set(["src/kept.ts:1"]);
  assert.equal(dropUnreferencedPathLineRefs(body, other), "- ![B1 Blocking](x) **Fix it**");
});

test("postReview: footer links BoopPr, the PR, and the review run", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, "## TL;DR\nLooks good.", 3, "high", ctx);
  const body = String(captured.body);
  assert.match(body, /<sub>Posted by \[BoopPr\]\(https:\/\/booppr\.com\)/);
  assert.match(
    body,
    /\[PR `0123456`\]\(https:\/\/app\.booppr\.com\/t\/qubitquilt\/prs\/qubitquilt\/boop\/42\)/,
  );
  assert.match(
    body,
    /\[review #3\]\(https:\/\/app\.booppr\.com\/t\/qubitquilt\/runs\/boop-x\)/,
  );
});

test("postReview: footer falls back to plain labels when the tenant URLs are unset", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, "## TL;DR\nLooks good.", 1, "high", {
    ...ctx,
    prUrl: null,
    runUrl: null,
  });
  const body = String(captured.body);
  assert.match(body, /· PR `0123456` · review #1 · good boy powered/);
  assert.ok(!body.includes("app.booppr.com"), "no tenant URL renders when unset");
});

test("postReview: renders the artifacts block above the git-hash footer", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(
    octokit,
    "## TL;DR\nLooks good.",
    1,
    "high",
    ctx,
    {},
    undefined,
    {
      reviewId: "run-uuid-1",
      bundleDir: "/boop/output",
      lenses: ["api-surface"],
      dashboardUrl: null,
    },
  );
  const body = String(captured.body);
  const artifactsAt = body.indexOf("### Artifacts");
  const footerAt = body.indexOf("<sub>Posted by [BoopPr]");
  const markerAt = body.indexOf("<!-- boop-head-sha:");
  assert.ok(artifactsAt >= 0, "artifacts block must render");
  assert.ok(footerAt > artifactsAt, "block sits above the footer");
  assert.ok(markerAt > artifactsAt, "block sits above the head-SHA marker");
  assert.match(body, /run `run-uuid-1`/);
  assert.match(body, /Bundle: `\/boop\/output`/);
});

test("postReview: no artifacts param keeps the body footer-only (back-compat)", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  await postReview(octokit, "## TL;DR\nLooks good.", 1, "high", ctx);
  assert.equal(String(captured.body).includes("### Artifacts"), false);
});

// --- local review mode ------------------------------------------------

test("postStatus and ensureStatusComment skip in local review mode", async () => {
  const log = recordingLogger();
  let reads = 0;
  const octokit = makeFakeOctokit({
    getComment: async () => {
      reads++;
      return { data: { body: "header" } };
    },
    updateComment: async () => {
      throw new Error("must not PATCH in local review mode");
    },
    createComment: async () => {
      throw new Error("must not CREATE in local review mode");
    },
  });
  const localCtx = { ...ctx, localReview: true, statusCommentId: null };
  await postStatus("failed", "boom", localCtx, { octokit, ...log });
  await updateStatusChecklist(localCtx, { octokit, ...log }, { prepare: { state: "done" } });
  assert.equal(await ensureStatusComment(octokit, localCtx, log, null, null), null);
  assert.equal(reads, 0);
  assert.ok(log.out.some((l) => /local review/.test(l.msg)));
});

// --- the Also-flagged placement-check exemption (BOOP-82) ----------------

const overflowSectionBody = (): string =>
  [
    "## TL;DR",
    "",
    "The overflow section is runner-owned; this prose is not.",
    "",
    "A stray reference to `src/prose.ts:7` sits outside the section.",
    "",
    "## Also flagged (not inlined)",
    "",
    "These findings carry neither an inline comment nor a Findings-table row. " +
      "They are listed here so nothing the review posted goes unread.",
    "",
    "| ID | Tier | Location | Summary |",
    "|----|------|----------|---------|",
    "| api-1s-deadline | Follow-up | `src/overflow.ts:95` | contract |",
    "",
    "…and 2 more in the artifact bundle's findings ledger (findings.json).",
    "",
    "## Non-Issues",
    "",
    "Verified `src/after.ts:3` after the section ends.",
  ].join("\n");

test("dropUnreferencedPathLineRefs: the Also-flagged section's anchors survive the empty-keys path (BOOP-82)", () => {
  const out = dropUnreferencedPathLineRefs(overflowSectionBody(), new Set());
  assert.match(out, /`src\/overflow\.ts:95`/, "the runner-owned row keeps its anchor");
  assert.match(out, /findings\.json/, "the pointer line survives");
  assert.doesNotMatch(out, /src\/prose\.ts:7/, "prose outside the section is still stripped");
  assert.doesNotMatch(out, /src\/after\.ts:3/, "the exemption ends at the next heading");
});

test("dropUnreferencedPathLineRefs: the exemption holds on the keyed path too (BOOP-82)", () => {
  const keys = new Set(["src/overflow.ts:95"]);
  const out = dropUnreferencedPathLineRefs(overflowSectionBody(), keys);
  assert.match(out, /`src\/overflow\.ts:95`/);
  assert.doesNotMatch(out, /src\/prose\.ts:7/);
  assert.doesNotMatch(out, /src\/after\.ts:3/);
});

test("dropUnreferencedPathLineRefs: the presented overflow table keeps its anchor (BOOP-82)", () => {
  // The presented form replaces the raw table; the heading survives the
  // rewrite, so the section-scoped exemption covers both shapes.
  const presented = overflowSectionBody().replace(
    "| ID | Tier | Location | Summary |\n|----|------|----------|---------|\n| api-1s-deadline | Follow-up | `src/overflow.ts:95` | contract |",
    "| ID | Finding |\n| -- | ------- |\n| ![api-1s-deadline: Follow-up](https://shieldcn.dev/badge/x.svg?size=xs) | **contract**<br><sub>`src/overflow.ts:95`</sub> |",
  );
  const out = dropUnreferencedPathLineRefs(presented, new Set());
  assert.match(out, /<sub>`src\/overflow\.ts:95`<\/sub>/, "the presented sub-line anchor survives");
});

test("dropUnreferencedPathLineRefs: an end-of-body Also-flagged section keeps its anchors (BOOP-82)", () => {
  // The third placement fallback puts the section last, where no `##`
  // heading ever closes the exemption. The close-at-body-end branch is
  // load-bearing there: a regression would strip the section's anchors
  // silently (PR #744 review, O2).
  const body = [
    "## TL;DR",
    "",
    "A stray `src/prose.ts:7` outside the section.",
    "",
    "## Also flagged (not inlined)",
    "",
    "These findings carry neither an inline comment nor a Findings-table row. " +
      "They are listed here so nothing the review posted goes unread.",
    "",
    "| ID | Tier | Location | Summary |",
    "|----|------|----------|---------|",
    "| api-1s-deadline | Follow-up | `src/overflow.ts:95` | contract |",
    "",
    "…and 2 more in the artifact bundle's findings ledger (findings.json).",
  ].join("\n");
  const out = dropUnreferencedPathLineRefs(body, new Set());
  assert.match(out, /`src\/overflow\.ts:95`/, "the last section's anchors survive to the body's end");
  assert.match(out, /findings\.json/, "the pointer survives");
  assert.doesNotMatch(out, /src\/prose\.ts:7/, "prose outside the section is still stripped");
});

test("the overflow section survives the full post pipeline: build, format, strip (BOOP-82)", () => {
  // The composition the three readers share: the narrate stage builds
  // the section from the shared heading constant, the summary stage
  // rewrites it into the presented table, and postReview's placement
  // check strips unreferenced path:line — except inside this section.
  // Each reader's unit tests use hand-built strings; this flows ONE
  // builder output through all three, so a heading one matcher accepts
  // and another misses fails here instead of stripping anchors at post
  // time (PR #744 review, F3).
  const raw = appendAlsoFlaggedSection(
    ["## TL;DR", "", "Body prose with `src/prose.ts:7` outside the section.", ""].join("\n"),
    [
      {
        id: "api-1s-deadline",
        severity: "follow-up",
        path: "src/overflow.ts",
        line: 95,
        title: "contract",
      },
      { id: "b-anchorless", severity: "blocking", path: "", line: 0, title: "no anchor finding" },
    ],
    2,
  );
  const formatted = formatReviewComment(raw, []);
  const shipped = dropUnreferencedPathLineRefs(formatted, new Set());
  // The presented table ships with its anchors, the no-anchor cell
  // survives, the pointer follows the rows, and prose outside the
  // section is stripped.
  assert.match(shipped, /<sub>`src\/overflow\.ts:95`<\/sub>/, "the presented anchor survives the strip");
  assert.match(shipped, /<sub>`no anchor`<\/sub>/);
  const pointerAt = shipped.indexOf("…and 2 more");
  const lastRowAt = shipped.lastIndexOf("<sub>`no anchor`</sub>");
  assert.ok(pointerAt > lastRowAt, "the pointer stays below the rows");
  assert.doesNotMatch(shipped, /src\/prose\.ts:7/, "prose outside the section is still stripped");
});

test("dropUnreferencedPathLineRefs: a case-varied heading earns no exemption (BOOP-82)", () => {
  // The exemption exists for the runner-owned section spelled by the
  // shared constant. A narrator-written case variant is ordinary
  // narrator prose: its unreferenced path:line references strip like
  // any other prose, which is the same rule the formatter applies by
  // not rewriting it (PR #744 re-review, F1 — both readers use one
  // case rule).
  const body = [
    "## Also flagged (NOT inlined)",
    "",
    "| ID | Tier | Location | Summary |",
    "|----|------|----------|---------|",
    "| api-1s-deadline | Follow-up | `src/overflow.ts:95` | contract |",
  ].join("\n");
  const out = dropUnreferencedPathLineRefs(body, new Set());
  assert.doesNotMatch(out, /src\/overflow\.ts:95/, "the case variant's anchors strip as narrator prose");
});

// --- BOOP-83: pre-post summary lint inside postReview ------------------

// postReviewForLint names the positional tail of postReview once, so the lint
// tests say which inline keys, ledger, and report sink they pass rather than
// counting commas (PR #998 re-review, clarity findings).
function postReviewForLint(
  octokit: Parameters<typeof postReview>[0],
  body: string,
  opts: {
    inlineKeys?: ReadonlySet<string>;
    findings?: Finding[];
    onLintReport?: (report: SummaryLintReport) => void;
    log?: ReturnType<typeof recordingLogger>;
    confidence?: "high" | "medium" | "low";
    reviewNumber?: number;
    degradedReason?: string | null;
  } = {},
): Promise<number | null> {
  return postReview(
    octokit,
    body,
    opts.reviewNumber ?? 1,
    opts.confidence ?? "low",
    ctx,
    opts.log ?? recordingLogger(),
    opts.inlineKeys,
    null,
    null,
    null,
    {
      findings: opts.findings,
      onLintReport: opts.onLintReport,
      degradedReason: opts.degradedReason,
    },
  );
}

test("postReview: canon#5 e7a4e3f husks restore from ledger when inline-backed or strip cleanly before posting (BOOP-83)", async () => {
  let captured;
  let reportSeen = null;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  const log = recordingLogger();
  const findings = [
    {
      id: "supersede-1",
      expert: "correctness",
      severity: "blocking",
      title: "Supersede is append-only in compiler",
      body: "Supersede drops old nodes.",
      path: "internal/compile/supersede.go",
      line: 42,
    },
    {
      id: "stale-2",
      expert: "correctness",
      severity: "follow-up",
      title: "StaleNodes merge semantics drop deletes",
      body: "StaleNodes fails on delete.",
      path: "internal/graph/stale.go",
      line: 117,
    },
  ];
  const seeded = [
    "## TL;DR",
    "",
    "Supersede itself (``) is append-only, and StaleNodes merge semantics (``) handle both paths.",
    "",
    "Also checked legacy (), prior row (), and ````.",
  ].join("\n");

  await postReviewForLint(octokit, seeded, {
    log,
    inlineKeys: new Set([
      "internal/compile/supersede.go:42",
      "internal/graph/stale.go:117",
    ]),
    findings: findings as never,
    onLintReport: (r) => { reportSeen = r; },
  });

  const posted = String(captured.body);
  assert.match(posted, /Supersede itself \(`internal\/compile\/supersede\.go:42`\) is append-only/);
  assert.match(posted, /StaleNodes merge semantics \(`internal\/graph\/stale\.go:117`\) handle both paths/);
  assert.match(posted, /Also checked legacy, prior row, and\./);
  assert.doesNotMatch(posted, /\(``\)|\(\)|````/);
  assert.equal(reportSeen.hits, 5);
  assert.equal(reportSeen.repaired, 2);
  assert.equal(reportSeen.unrepairable, 3);
  assert.ok(log.out.some((e) => e.level === "ERROR" && e.stage === "summary-lint"));
});

test("postReview: boop#233 937dac9 replay shape strips unreferenced prose refs without leaving () husks (BOOP-83)", async () => {
  let captured;
  let reportSeen = null;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  const log = recordingLogger();
  const body = [
    "## TL;DR",
    "",
    "This would shadow any tenant ever slugged legacy (`internal/store/tenants.go`:12) and treats an unparsable prior value as no prior row (`internal/store/prior.go`:34).",
  ].join("\n");

  await postReviewForLint(octokit, body, {
    confidence: "medium",
    log,
    inlineKeys: new Set(),
    onLintReport: (r) => { reportSeen = r; },
  });

  const posted = String(captured.body);
  assert.doesNotMatch(posted, /\(\)/);
  assert.match(posted, /slugged legacy and treats an unparsable prior value as no prior row\./);
  assert.equal(reportSeen.hits, 2);
  assert.equal(reportSeen.unrepairable, 2);
});

test("postReview: orphan B2 prose reference is resolved or dropped and never ships dangling (BOOP-83)", async () => {
  let captured;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  const body = [
    "## TL;DR",
    "",
    "B2 must be addressed before merging, while F9 is unknown.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| B1 | 🔴 Blocking | `src/a.ts:1` | First bug |",
  ].join("\n");

  await postReviewForLint(octokit, body, {
    inlineKeys: new Set(["src/a.ts:1"]),
    findings: [
      {
        id: "b-1",
        expert: "correctness",
        severity: "blocking",
        title: "First bug",
        body: "b",
        path: "src/a.ts",
        line: 1,
      },
      {
        id: "b-2",
        expert: "correctness",
        severity: "blocking",
        title: "Missing null check in token parser",
        body: "b",
        path: "src/b.ts",
        line: 9,
      },
    ],
  });

  const posted = String(captured.body);
  assert.doesNotMatch(posted, /\bB2\b/);
  assert.doesNotMatch(posted, /\bF9\b/);
  assert.match(posted, /Missing null check in token parser must be addressed before merging/);
});

test("postReview: one call runs the pre-strip and post-strip lint passes together (PR #998)", async () => {
  // The pre pass restores the ledger-backed husk; dropUnreferencedPathLineRefs
  // then strips the unreferenced prose path:line, and the post pass removes
  // the husk that stripping left behind. Both reports merge into one.
  let captured;
  let reportSeen = null;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  const body = [
    "## TL;DR",
    "",
    "Supersede itself (``) is append-only. The stale path is (`src/gone.ts`:12).",
  ].join("\n");

  await postReviewForLint(octokit, body, {
    inlineKeys: new Set(["internal/compile/supersede.go:42"]),
    findings: [
      {
        id: "supersede-1",
        expert: "correctness",
        severity: "blocking",
        title: "Supersede is append-only in compiler",
        body: "Supersede drops old nodes.",
        path: "internal/compile/supersede.go",
        line: 42,
      },
    ],
    onLintReport: (r) => { reportSeen = r; },
  });

  const posted = String(captured.body);
  assert.match(posted, /Supersede itself \(`internal\/compile\/supersede\.go:42`\) is append-only/);
  assert.doesNotMatch(posted, /src\/gone\.ts|\(\)/);
  assert.equal(reportSeen.hits, 2, "one restored husk and one stripped husk");
  assert.equal(reportSeen.repaired, 1);
  assert.equal(reportSeen.unrepairable, 1);
});

test("postReview without a findings ledger degrades to strip-only, never restoring or rewriting (PR #998 F1)", async () => {
  // The option is optional so an older caller cannot fail the post. With no
  // ledger the lint must not invent a reference or a title fragment: it
  // strips the husk and drops the orphan id, and says so in the report.
  let captured;
  let reportSeen = null;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  const body = [
    "## TL;DR",
    "",
    "Supersede itself (``) is append-only, and B2 is the main concern.",
  ].join("\n");

  await postReviewForLint(octokit, body, {
    inlineKeys: new Set(),
    onLintReport: (r) => { reportSeen = r; },
  });

  const posted = String(captured.body);
  assert.match(posted, /Supersede itself is append-only, and is the main concern\./);
  assert.doesNotMatch(posted, /\(``\)|\bB2\b/);
  assert.equal(reportSeen.hits, 2);
  assert.equal(reportSeen.repaired, 0);
  assert.equal(reportSeen.unrepairable, 2);
});

test("postReview: clean summary passes untouched with zero lint hits (BOOP-83)", async () => {
  let captured;
  let reportSeen = null;
  const octokit = makeFakeOctokit({
    createComment: async (args) => { captured = args; return { data: {} }; },
  });
  const clean = [
    "## TL;DR",
    "",
    "Calling render() is safe. See `src/kept.ts:10`.",
    "",
    "## Findings",
    "",
    "| ID | Finding |",
    "| -- | ------- |",
    "| ![B1 Blocking](https://shieldcn.dev/group/badge/B1-grey+badge/Blocking-critical.svg?size=xs) | **Keep this**<br><sub>`src/kept.ts:10`</sub> |",
  ].join("\n");

  await postReviewForLint(octokit, clean, {
    confidence: "high",
    inlineKeys: new Set(["src/kept.ts:10"]),
    onLintReport: (r) => { reportSeen = r; },
  });

  const posted = String(captured.body);
  assert.ok(posted.includes(clean), "clean summary body must remain byte-identical");
  assert.equal(reportSeen.hits, 0);
  assert.deepEqual(reportSeen.samples, []);
});
