import { test } from "node:test";
import assert from "node:assert/strict";

import {
  STAGES,
  REVIEW_SUB_STAGES,
  runStages,
  runSubWorkflow,
  checklistUpdatesForStage,
  checklistStartUpdatesForStage,
  ctxWithAdjudications,
  priorAdjudicationsSubStage,
  adversaryTrapsSubStage,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS,
} from "./workflow.ts";
import { applyVerdicts } from "./validate.ts";
import { SKILL_NAMES, configureResolvedSkills } from "./experts/registry.ts";
import { parseReviewOutput, isPermanent402 } from "./openrouter.ts";
import type { Ctx, Deps, Finding, State } from "../types.ts";
import { statusPostCall, recordingDeps, fakeOctokit, fakeCtx, fakeReview, testGapFinding, canon5Findings, canon5Telemetry, prNarrativeDeps, PRIOR_SUMMARY_OK, runFraming, FIX_STAGE, runNarrateFixture, ANCHOR_DIFF, DELETION_ONLY_DIFF, anchorBlock, reviewAfterNarrate, assertRowsJoinFindings, runNarrateStage } from "./workflow_test_helpers.ts";

// BOOP-293: the OpenRouter key arrives as a mounted file and
// nothing else. The receiver picks which file — the tenant's
// BYOK Secret or the platform one — and BOOP_OPENROUTER_API_KEY_PATH
// is the pointer. A BOOP_OPENROUTER_API_KEY env shortcut used to
// win over the file; it is gone, because a plaintext key in the
// Job spec is stored unencrypted in etcd.
//
// Setting it here is the point: the handshake must ignore it and
// read the mount, so a receiver that regressed to the env shape
// would fail loudly here rather than quietly use the platform key.


test("narrate resolves inline snippet anchors against the diff and folds the unanchorable ones (BOOP-438)", async () => {
  // The narrator emits the JSON inline shape with a verbatim
  // `existing_code`. The narrate stage resolves each line from the
  // diff, keeps the anchored comment, and folds the snippet that is
  // not in the diff into the summary instead of guessing a line.
  const diff = [
    "diff --git a/src/foo.ts b/src/foo.ts",
    "--- a/src/foo.ts",
    "+++ b/src/foo.ts",
    "@@ -10,3 +10,4 @@",
    " const a = 1;",
    "+const inserted = true;",
    " const b = 2;",
    " const c = 3;",
  ].join("\n");
  const block =
    "=== SUMMARY ===\n" +
    "## TL;DR\n" +
    "A body long enough to clear the parser's two-hundred-byte shape check, " +
    "with a heading and a findings table so the structure guard accepts it. " +
    "It exists only to exercise the anchoring path end to end in this test.\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File : Line | Summary |\n" +
    "|----|------|-------------|---------|\n" +
    "| B1 | 🔴 Blocking | `src/foo.ts:13` | rename |\n" +
    "| F1 | 🟡 Follow-up | `src/bar.ts:1` | lost |\n" +
    "=== INLINE COMMENTS ===\n" +
    '{"id":"B1","path":"src/foo.ts","existing_code":"const c = 3;","body":"rename this"}\n' +
    '{"id":"F1","path":"src/bar.ts","existing_code":"const not_here = 0;","body":"cannot anchor"}\n' +
    "=== CONFIDENCE ===\nlow\n=== END ===\n";
  const deps = recordingDeps({
    execFile: async (cmd, args) =>
      cmd === "git" && args[0] === "diff" ? { stdout: diff } : { stdout: "" },
    fs: { readFile: async () => "const a = 1;\nconst b = 2;\nconst c = 3;\n" },
  });
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    pickExperts: () => ["stub-expert"],
    runExperts: async () => [
      {
        id: "B-1",
        expert: "stub-expert",
        severity: "blocking" as const,
        title: "rename",
        body: "The rename hides a mutation the caller cannot see.",
        path: "src/foo.ts",
        line: 13,
      },
      {
        id: "F-1",
        expert: "stub-expert",
        severity: "follow-up" as const,
        title: "lost",
        body: "The lost finding cannot be anchored to the diff.",
        path: "src/bar.ts",
        line: 5,
      },
    ],
    gather: (findings: unknown[]) => findings,
    metaReview: async () => ({ reDispatch: [] }),
    runNarrator: async () => parseReviewOutput(block),
  };
  const state: { openrouterApiKey?: string } = { openrouterApiKey: "fake" };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides, state);
  const review = (state as { review?: { inlineComments: Array<{ path: string; line: number; narratorId?: string; existingCode?: string }>; summary: string } }).review;
  assert.ok(review, "state.review must be set");
  assert.equal(review.inlineComments.length, 1, "only the anchored comment survives");
  assert.equal(review!.inlineComments[0]!.path, "src/foo.ts");
  assert.equal(review!.inlineComments[0]!.line, 13);
  assert.equal(review!.inlineComments[0]!.narratorId, "B1");
  assert.equal(review!.inlineComments[0]!.existingCode, "const c = 3;");
  assert.match(review!.summary, /Findings without a resolved anchor/);
  assert.match(review!.summary, /cannot anchor/);
  // The unanchored finding's table row is dropped, not left as an empty
  // File : Line cell beside the same finding in prose; the anchored row
  // survives (an over-broad drop would otherwise pass silently).
  assert.equal(/\|\s*F1\s*\|/.test(review!.summary), false);
  assert.match(review!.summary, /\|\s*B1\s*\|/);
  // The narrate-stage unanchored count is recorded for the inlines
  // checklist row.
  const unanchoredCount = (state as { unanchoredInlineCount?: number }).unanchoredInlineCount;
  assert.equal(unanchoredCount, 1);
  // Exercise the count chain as one flow: the state narrate produced
  // renders the unanchored count in the inlines checklist detail.
  const inlinesRow = checklistUpdatesForStage(
    { ...fakeCtx },
    state as unknown as Parameters<typeof checklistUpdatesForStage>[1],
    "inlines",
  ).inlines;
  assert.deepEqual(inlinesRow, {
    state: "done",
    detail: "1 posted, 1 unanchored (in summary)",
  });
});

test("narrate keeps an id-less unanchorable comment's row and folds its body (BOOP-438)", async () => {
  // The id-less form is the legacy shape. It carries no ownership
  // signal, so the drop never fires for it: a row dropped on path
  // proximity alone can belong to a finding whose own inline never
  // anchored, and that finding would vanish from the posted review.
  const block = anchorBlock(
    [
      "| B1 | 🔴 Blocking | `src/foo.ts:13` | rename |",
      "| F1 | 🟡 Follow-up | `src/bar.ts:1` | lost |",
    ],
    [
      '{"id":"B1","path":"src/foo.ts","existing_code":"const c = 3;","body":"rename this"}',
      '{"path":"src/bar.ts","existing_code":"const not_here = 0;","body":"cannot anchor"}',
    ],
  );
  const state = await runNarrateFixture(ANCHOR_DIFF, block, [
    { id: "B-1", expert: "stub-expert", severity: "blocking", title: "rename", body: "The rename hides a mutation the caller cannot see.", path: "src/foo.ts", line: 13 },
    { id: "F-1", expert: "stub-expert", severity: "follow-up", title: "lost", body: "The rename hides a mutation the caller cannot see.", path: "src/bar.ts", line: 5 },
  ]);
  const review = reviewAfterNarrate(state);
  assert.match(review.summary, /\|\s*B1\s*\|/);
  // An id-less comment carries no ownership signal, so its row survives:
  // dropping by path can delete a finding whose own inline never
  // anchored, and nothing guarantees that finding reaches the fold. The
  // duplicate prose entry is the recoverable outcome.
  assert.match(review.summary, /\|\s*F1\s*\|/);
  assert.match(review.summary, /Findings without a resolved anchor/);
  assert.match(review.summary, /cannot anchor/);
  assert.equal(state.unanchoredInlineCount, 1);
});

test("narrate refuses to drop a row an anchored inline claims by id (BOOP-438)", async () => {
  // A duplicated narrator id: the same B1 on an anchored comment and an
  // unanchorable one. The row belongs to the anchored finding — the
  // reconciler pinned it to the anchored inline's path:line — so the id
  // drop must decline rather than delete a live row and re-fold it as
  // unanchorable.
  const diff = [
    "diff --git a/src/bar.ts b/src/bar.ts",
    "--- a/src/bar.ts",
    "+++ b/src/bar.ts",
    "@@ -1,3 +1,3 @@",
    " ctx()",
    "+const guard = true;",
    " ctx2()",
  ].join("\n");
  const block = anchorBlock(
    ["| B1 | 🔴 Blocking | `src/bar.ts:1` | anchored |"],
    [
      '{"id":"B1","path":"src/bar.ts","existing_code":"const guard = true;","body":"guard this"}',
      '{"id":"B1","path":"src/bar.ts","existing_code":"const not_here = 0;","body":"cannot anchor"}',
    ],
  );
  const state = await runNarrateFixture(diff, block, [
    { id: "B-1", expert: "stub-expert", severity: "blocking", title: "anchored", body: "The rename hides a mutation the caller cannot see.", path: "src/bar.ts", line: 5 },
  ]);
  const review = reviewAfterNarrate(state);
  assert.match(review.summary, /\|\s*B1\s*\|/);
  assert.match(review.summary, /src\/bar\.ts:2/);
  assert.match(review.summary, /cannot anchor/);
  assert.equal(state.unanchoredInlineCount, 1);
});

test("narrate keeps an id-less unanchorable comment's row beside an anchored inline on the same path (BOOP-438)", async () => {
  // The id-less comment carries no ownership signal, so it is never a
  // drop candidate — even when an anchored inline at the same path has
  // already claimed the row. The anchored finding's row must survive.
  const diff = [
    "diff --git a/src/bar.ts b/src/bar.ts",
    "--- a/src/bar.ts",
    "+++ b/src/bar.ts",
    "@@ -1,3 +1,3 @@",
    " ctx()",
    "+const guard = true;",
    " ctx2()",
  ].join("\n");
  const block = anchorBlock(
    ["| B1 | 🔴 Blocking | `src/bar.ts:1` | anchored |"],
    [
      '{"id":"B1","path":"src/bar.ts","existing_code":"const guard = true;","body":"guard this"}',
      '{"path":"src/bar.ts","existing_code":"const not_here = 0;","body":"cannot anchor"}',
    ],
  );
  const state = await runNarrateFixture(diff, block, [
    { id: "B-1", expert: "stub-expert", severity: "blocking", title: "anchored", body: "The rename hides a mutation the caller cannot see.", path: "src/bar.ts", line: 5 },
  ]);
  const review = reviewAfterNarrate(state);
  assert.match(review.summary, /\|\s*B1\s*\|/);
  assert.match(review.summary, /src\/bar\.ts:2/);
  assert.match(review.summary, /cannot anchor/);
});

test("narrate anchors a guessed in-diff line against the scope's changed-file set (BOOP-357)", async () => {
  // The narrate stage reads `scope.changedFiles` and passes it to the
  // resolver. The snippet matches nothing, but the file is in scope, so
  // the comment stays postable at the first new-side line instead of
  // being folded to summary-only.
  const block = anchorBlock(
    ["| B1 | 🔴 Blocking | `src/foo.ts:10` | guess me |"],
    ['{"id":"B1","path":"src/foo.ts","existing_code":"const absent = 0;","body":"guess me"}'],
  );
  const state = await runNarrateStage(
    block,
    [
      { id: "B-1", expert: "stub-expert", severity: "blocking", title: "guess me", body: "The snippet did not match, but the file is in the reviewed scope.", path: "src/foo.ts", line: 10 },
    ],
    {
      ...fakeCtx,
      scope: {
        range: `main...${fakeCtx.prHeadSha}`,
        changedFiles: ["src/foo.ts"],
        crossChecked: false,
      },
    },
    {
      execFile: async (cmd: string, args: string[]) =>
        cmd === "git" && args[0] === "diff" ? { stdout: ANCHOR_DIFF } : { stdout: "" },
    },
  );
  const review = reviewAfterNarrate(state);
  assert.equal(review.inlineComments.length, 1);
  assert.equal(review.inlineComments[0]!.path, "src/foo.ts");
  assert.equal(review.inlineComments[0]!.line, 10);
  assert.doesNotMatch(review.summary, /Findings without a resolved anchor/);
  assert.equal(state.unanchoredInlineCount, 0);
  // BOOP-356: a postable guess is a posted inline, not an unanchored
  // row — the artifact's `unanchored` array stays empty.
  assert.deepEqual(state.unanchoredInlines, []);
});

test("narrate routes an out-of-scope comment with no moved row to Adjacent observations (BOOP-361 review F1/F4, O1)", async () => {
  // The route, not the skip: the narrator folded the finding, so its
  // table row does not exist, the reconciler moved nothing, and the
  // comment itself becomes the adjacent bullet. A regression here falls
  // back to the tier-badged fold section — the exact shape BOOP-361
  // exists to remove. The fixture also pins the record contract (F4):
  // the routed finding drops out of the dedupe record instead of
  // reading as a narrator merge, and the reading order (O1): the fresh
  // section sits between the Findings table and the prose sections.
  const block = anchorBlock(
    ["| B1 | 🔴 Blocking | `src/foo.ts:10` | guess row |"],
    [
      '{"id":"B1","path":"src/foo.ts","existing_code":"const absent = 0;","body":"guess body"}',
      '{"id":"F1","path":"src/bar.ts","existing_code":"const alsoAbsent = 0;","body":"the caller side also needs the guard"}',
    ],
  )
    // Prose sections after the table, so the fresh section's insert
    // position is observable (O1).
    .replace(
      "\n=== INLINE COMMENTS ===",
      "\n\n## Non-Issues (explicitly verified)\n\n- Verified the guard holds.\n\n## What this PR does well\n\nThe guard reads clearly.\n\n=== INLINE COMMENTS ===",
    );
  const state = await runNarrateStage(
    block,
    [
      { id: "B-1", expert: "stub-expert", severity: "blocking", title: "guess row", body: "The in-scope snippet did not match.", path: "src/foo.ts", line: 10 },
      { id: "F-1", expert: "stub-expert", severity: "follow-up", title: "fold me", body: "The out-of-scope snippet cannot be anchored.", path: "src/bar.ts", line: 1 },
    ],
    {
      ...fakeCtx,
      scope: {
        range: `main...${fakeCtx.prHeadSha}`,
        changedFiles: ["src/foo.ts"],
        crossChecked: false,
      },
    },
    {
      execFile: async (cmd: string, args: string[]) =>
        cmd === "git" && args[0] === "diff" ? { stdout: ANCHOR_DIFF } : { stdout: "" },
    },
  );
  const review = reviewAfterNarrate(state);
  assert.equal(review.inlineComments.length, 1);
  assert.equal(review.inlineComments[0]!.path, "src/foo.ts");
  // The route, not the skip: the comment's own body renders as the
  // adjacent bullet — the finding has no row, so no canonical body
  // arrived ahead of it.
  assert.match(review.summary, /## Adjacent observations/);
  assert.match(review.summary, /- `src\/bar\.ts` — the caller side also needs the guard/);
  assert.doesNotMatch(review.summary, /The out-of-scope snippet cannot be anchored\./);
  assert.doesNotMatch(review.summary, /Findings without a resolved anchor/);
  assert.doesNotMatch(review.summary, /Follow-up/);
  // Single render: exactly one bullet under the heading (BOOP-361
  // review, B1's count pattern).
  const adjacentAt = review.summary.indexOf("## Adjacent observations");
  const nextHeading = review.summary.indexOf("\n## ", adjacentAt + 1);
  const section = review.summary.slice(adjacentAt, nextHeading);
  assert.equal(
    section.split("\n").filter((l) => l.startsWith("- ")).length,
    1,
    "the routed finding renders once",
  );
  // Reading order (O1): findings above the praise sections, the same
  // order the walk route enforces.
  const findingsAt = review.summary.indexOf("## Findings");
  const b1Row = review.summary.indexOf("| B1 |");
  const nonIssuesAt = review.summary.indexOf("## Non-Issues");
  const wellAt = review.summary.indexOf("## What this PR does well");
  assert.ok(
    findingsAt < b1Row && b1Row < adjacentAt && adjacentAt < nonIssuesAt && nonIssuesAt < wellAt,
    "the fresh section sits between the Findings table and the prose sections",
  );
  // The anchoring truth is unchanged: the routed comment is still a
  // folded row on State, with its path-in-diff marker.
  assert.equal(state.unanchoredInlineCount, 1);
  assert.deepEqual(state.unanchoredInlines, [
    {
      path: "src/bar.ts",
      body: "the caller side also needs the guard",
      narratorId: "F1",
      pathInDiff: false,
    },
  ]);
  assertRowsJoinFindings(
    (state.unanchoredInlines ?? []) as Array<{ narratorId?: string }>,
    (state.findings ?? []) as Array<{ id: string }>,
  );
  // The record contract (F4): the routed finding renders in the
  // section, so the dedupe record must not report it as a narrator
  // merge; the kept in-scope row is not folded either.
  assert.deepEqual(state.dedupeRecord, []);
});

test("narrate hides verified non-issues from the narrator and renders them under Non-Issues (BOOP-360)", async () => {
  // ADR-RETRO-C-04: a non-issue survives the kill filter but must
  // never enter the narrator's source list. The reconciler numbers
  // table rows by position within each tier, so a non-issue in the
  // narrator's view would shift its tier's numbering and could pin one
  // finding's prose onto another (the boop-210 misattribution class).
  // The section rendering reads state.findings after the narrator has
  // run, so the non-issue still reaches the posted summary — through
  // the Non-Issues section, never the table.
  const block = anchorBlock(
    ["| B1 | 🔴 Blocking | `src/foo.ts:10` | guess me |"],
    ['{"id":"B1","path":"src/foo.ts","existing_code":"const absent = 0;","body":"guess body"}'],
  );
  const findings = [
    {
      id: "B-1",
      expert: "stub-expert",
      severity: "blocking",
      title: "guess me",
      body: "The snippet did not match, but the file is in the reviewed scope.",
      path: "src/foo.ts",
      line: 10,
    },
    {
      id: "k6-verified",
      expert: "load-performance",
      severity: "info",
      title: "Load output byte-identical to develop",
      body: "The k6 run finished byte-identical to develop, so nothing is filed here.",
      kind: "non-issue" as const,
    },
  ];
  let narratorSaw: Array<{ id?: string; kind?: string }> | undefined;
  const deps = recordingDeps({
    execFile: async (cmd, args) =>
      cmd === "git" && args[0] === "diff" ? { stdout: ANCHOR_DIFF } : { stdout: "" },
    fs: { readFile: async () => "const a = 1;\nconst b = 2;\nconst c = 3;\n" },
  });
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    pickExperts: () => ["stub-expert"],
    runExperts: async () => findings,
    gather: (f: unknown[]) => f,
    metaReview: async () => ({ reDispatch: [] }),
    runNarrator: async (
      _key: string,
      narrateCtx: { findings?: Array<{ id?: string; kind?: string }> },
    ) => {
      narratorSaw = narrateCtx.findings;
      return parseReviewOutput(block);
    },
  };
  const state: Record<string, unknown> = { openrouterApiKey: "fake" };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides, state);
  // The narrator's source list is findings-only: the non-issue is not
  // in it, and it was not silently renumbered around either.
  assert.ok(narratorSaw, "the narrator override ran");
  assert.deepEqual(
    (narratorSaw as Array<{ id?: string }>).map((f) => f.id),
    ["B-1"],
  );
  // The finding ledger still carries the non-issue — it survived the
  // kill filter and it is what the artifact's non_issues array reads.
  assert.equal(((state.findings ?? []) as Array<{ id?: string }>).length, 2);
  // The summary renders the non-issue under its section, not the table.
  const review = reviewAfterNarrate(state);
  assert.match(review.summary, /## Non-Issues \(explicitly verified\)/);
  assert.match(
    review.summary,
    /- The k6 run finished byte-identical to develop, so nothing is filed here\./,
  );
  const findingsAt = review.summary.indexOf("## Findings");
  const nonIssuesAt = review.summary.indexOf("## Non-Issues");
  assert.ok(findingsAt >= 0 && findingsAt < nonIssuesAt, "Non-Issues follows the Findings table");
});

test("the challenge and adversary passes cannot erase a verified non-issue (BOOP-360)", async () => {
  // The kill filter is not the last gate: meta-review (the validator's
  // challenge pass) and the adversary pass sit between it and narrate,
  // and both judge defect claims. Neither ever sees the non-issue — a
  // validator that rejects every claim it is shown and an adversary
  // that drops everything it is shown still cannot touch the
  // verification receipt. The non-issue reaches the Non-Issues section
  // by construction, not by the gates' mercy.
  const block = anchorBlock(
    ["| B1 | 🔴 Blocking | `src/foo.ts:10` | guess me |"],
    ['{"id":"B1","path":"src/foo.ts","existing_code":"const absent = 0;","body":"guess body"}'],
  );
  const findings = [
    {
      id: "B-1",
      expert: "stub-expert",
      severity: "blocking",
      title: "guess me",
      body: "The snippet did not match, but the file is in the reviewed scope.",
      path: "src/foo.ts",
      line: 10,
    },
    {
      id: "k6-verified",
      expert: "load-performance",
      severity: "info",
      title: "Load output byte-identical to develop",
      body: "The k6 run finished byte-identical to develop, so nothing is filed here.",
      kind: "non-issue" as const,
    },
  ];
  let validatorSaw: Array<{ id?: string; kind?: string }> | undefined;
  let adversarySaw: Array<{ id?: string; kind?: string }> | undefined;
  const deps = recordingDeps({
    execFile: async (cmd, args) =>
      cmd === "git" && args[0] === "diff" ? { stdout: ANCHOR_DIFF } : { stdout: "" },
    fs: { readFile: async () => "const a = 1;\nconst b = 2;\nconst c = 3;\n" },
  });
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    pickExperts: () => ["stub-expert"],
    runExperts: async () => findings,
    gather: (f: unknown[]) => f,
    // The validator confirms the tiered finding — and is never shown
    // the non-issue to reject.
    validateFindings: async (input: Array<{ id?: string; kind?: string }>) => {
      validatorSaw = input;
      return input
        .filter((f) => f.id === "B-1")
        .map((f) => ({ id: f.id ?? "", verdict: "confirmed" as const, reason: "stands" }));
    },
    // The adversary drops the tiered finding outright.
    adversaryPass: async (input: Array<{ id?: string; kind?: string }>) => {
      adversarySaw = input;
      return {
        verdicts: input
          .filter((f) => f.id === "B-1")
          .map((f) => ({ id: f.id ?? "", action: "drop" as const, reason: "adversary disagrees" })),
        aiGenerated: false,
        dropThreshold: 0.5,
        ran: true,
      };
    },
    runNarrator: async () => parseReviewOutput(block),
  };
  const state: Record<string, unknown> = { openrouterApiKey: "fake" };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides, state);
  // Neither gate was shown the non-issue.
  assert.deepEqual(
    (validatorSaw ?? []).map((f) => f.id),
    ["B-1"],
    "the challenge pass judges defect claims only",
  );
  assert.deepEqual(
    (adversarySaw ?? []).map((f) => f.id),
    ["B-1"],
    "the adversary pass judges defect claims only",
  );
  // The tiered finding did not survive the gates — the non-issue did.
  assert.deepEqual(
    ((state.findings ?? []) as Array<{ id?: string }>).map((f) => f.id),
    ["k6-verified"],
  );
  assert.deepEqual(
    ((state.rejectedFindings ?? []) as Array<{ id?: string; reject_stage?: string }>).map(
      (f) => [f.id, f.reject_stage],
    ),
    [["B-1", "adversary.rejected"]],
  );
  // And the summary still renders the verification receipt.
  const review = reviewAfterNarrate(state);
  assert.match(review.summary, /## Non-Issues \(explicitly verified\)/);
  assert.match(
    review.summary,
    /- The k6 run finished byte-identical to develop, so nothing is filed here\./,
  );
});
