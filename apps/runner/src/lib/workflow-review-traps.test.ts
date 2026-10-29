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

// --- the adversary trap pass (BOOP-380) ------------------------------------

test("the trap sub-stage re-gates generated findings through the kill filter (BOOP-380)", async () => {
  // The trap pass joins the pipeline AFTER the kill filter ran, so the
  // sub-stage applies the same mechanical gate the meta-review re-pass
  // uses (BOOP-69). A well-formed trap enters state.findings; a stub
  // dies into the same rejected ledger with the kill_filter stage tag
  // intact and a reason that records where the death happened.
  const good: Finding = {
    id: "TRAP-1",
    expert: "adversary-trap",
    severity: "follow-up",
    title: "Hidden trap",
    body: "The handler swallows the cancellation error and returns success.",
    path: "src/a.ts",
    line: 10,
    adversaryGenerated: true,
  };
  const stub: Finding = {
    id: "TRAP-2",
    expert: "adversary-trap",
    severity: "info",
    title: "stub",
    body: "too short",
    path: "src/a.ts",
    line: 11,
    adversaryGenerated: true,
  };
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "1" },
  } as unknown as Deps;
  const state: Record<string, unknown> = { findings: [], rejectedFindings: [] };
  await adversaryTrapsSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    { adversaryTrapPass: async () => ({ traps: [good, stub], suppressed: 1, ran: true }) },
    state as never,
  );
  assert.deepEqual(
    (state.findings as Finding[]).map((f) => f.id),
    ["TRAP-1"],
  );
  const rejected = state.rejectedFindings as Array<{
    id: string;
    rejected_reason?: string;
    reject_stage?: string;
  }>;
  assert.deepEqual(
    rejected.map((f) => [f.id, f.reject_stage]),
    [["TRAP-2", "kill_filter.too_short"]],
    "the re-gate keeps the kill_filter stage vocabulary",
  );
  assert.match(rejected[0]!.rejected_reason ?? "", /^adversary-trap re-gate: /);
  assert.deepEqual(state.adversaryTrapSummary, {
    ran: true,
    generated: 1,
    suppressed: 1,
    rejected: 1,
  });
});

test("a throwing trap pass is fail-open (BOOP-380)", async () => {
  const kept: Finding = {
    id: "B-1",
    expert: "stub-expert",
    severity: "blocking",
    title: "keep me",
    body: "The existing finding survives a failed generation pass.",
    path: "src/a.ts",
    line: 10,
  };
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "1" },
  } as unknown as Deps;
  const state: Record<string, unknown> = { findings: [kept], rejectedFindings: [] };
  await adversaryTrapsSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    { adversaryTrapPass: async () => { throw new Error("boom"); } },
    state as never,
  );
  assert.equal((state.findings as Finding[]).length, 1, "the review completes unchanged");
  assert.equal((state.rejectedFindings as unknown[]).length, 0);
  assert.deepEqual(state.adversaryTrapSummary, {
    ran: false,
    generated: 0,
    suppressed: 0,
    rejected: 0,
  });
});

test("the sub-stage drives the real pass when no override is given (BOOP-380, PR #738 F1)", async () => {
  // F1: every other trap test injects the pass through the override
  // seam, so the enabled no-override branch — the production wiring —
  // never ran. This test stubs only the transport and lets the real
  // runTrapsPass execute: the minted id, the lens, the stamp, the body
  // note, and the summary counts are the real module's output.
  const calls: Array<{ stage?: string }> = [];
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "1" },
    callOpenRouter: async (_prompt: string, callOpts: { stage?: string }) => {
      calls.push(callOpts?.stage);
      return {
        text: JSON.stringify({
          traps: [
            {
              path: "src/a.ts",
              line: 10,
              snippet: "const handler = () => 1;",
              severity: "follow-up",
              title: "Hidden trap",
              body: "The handler swallows the cancellation error and returns success.",
            },
          ],
        }),
        model: "m",
      };
    },
  } as unknown as Deps;
  const state: Record<string, unknown> = { findings: [], rejectedFindings: [] };
  await adversaryTrapsSubStage({ ...fakeCtx } as Ctx, deps, {}, state as never);
  const findings = state.findings as Finding[];
  assert.equal(findings.length, 1);
  const trap = findings[0]!;
  assert.equal(trap.id, "TRAP-1", "the real module minted the id");
  assert.equal(trap.expert, "adversary-trap");
  assert.equal(trap.adversaryGenerated, true);
  assert.match(trap.body, /source: adversary trap pass/);
  assert.deepEqual(calls, ["adversary-traps"]);
  assert.deepEqual(state.adversaryTrapSummary, {
    ran: true,
    generated: 1,
    suppressed: 0,
    rejected: 0,
  });
});

test("the real pass drops a stub body at validation — the source note cannot buy it past the gate (BOOP-380, PR #738 F1)", async () => {
  // The note the pass appends is provenance, not content. Judged after
  // the append it inflates every trap past the kill filter's underweight
  // threshold, so validation judges the RAW body against the same
  // exported threshold. A stub-bodied trap dies before the re-gate: no
  // finding, no ledger row, and the dropped count is the only record.
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "1" },
    callOpenRouter: async () => ({
      text: JSON.stringify({
        traps: [
          {
            path: "src/a.ts",
            line: 10,
            severity: "follow-up",
            title: "Healthy trap",
            body: "The handler swallows the cancellation error and returns success.",
          },
          {
            path: "src/b.ts",
            line: 20,
            severity: "info",
            title: "Stub trap",
            body: "typo.",
          },
        ],
      }),
      model: "m",
    }),
  } as unknown as Deps;
  const state: Record<string, unknown> = { findings: [], rejectedFindings: [] };
  await adversaryTrapsSubStage({ ...fakeCtx } as Ctx, deps, {}, state as never);
  const findings = state.findings as Finding[];
  assert.deepEqual(findings.map((f) => f.title), ["Healthy trap"]);
  assert.equal((state.rejectedFindings as unknown[]).length, 0);
  // The surviving trap's raw content cleared the threshold on its own;
  // the note rides on top as provenance.
  assert.match(findings[0]!.body, /source: adversary trap pass/);
});

test("the dedupe pool excludes the rejected ledger (BOOP-380, PR #738 O4)", async () => {
  // The settled rule dedupes against the findings the pipeline KEPT.
  // A trap restating a finding the adversary DROPPED survives: the
  // drop was a judgment about that finding's evidence, not a dedupe
  // concern, and a rejected finding never posts so nothing can
  // double-post. Folding the ledger into the pool would suppress this
  // trap, which is the regression this test exists to catch.
  const dropped: Finding = {
    id: "B-9",
    expert: "stub-expert",
    severity: "info",
    title: "Dropped shape",
    body: "The adversary dropped this finding earlier in the run.",
    path: "src/a.ts",
    line: 3,
    snippet: "const dropped = 1;",
  };
  const kept: Finding = {
    id: "B-1",
    expert: "stub-expert",
    severity: "blocking",
    title: "Unrelated kept finding",
    body: "The kept finding shares nothing with the incoming trap.",
    path: "src/b.ts",
    line: 7,
  };
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "1" },
    callOpenRouter: async () => ({
      text: JSON.stringify({
        traps: [
          {
            path: "src/a.ts",
            line: 30,
            snippet: "const dropped = 1;",
            severity: "info",
            title: "Dropped shape",
            body: "The trap restates the dropped finding's title and its code.",
          },
        ],
      }),
      model: "m",
    }),
  } as unknown as Deps;
  const state: Record<string, unknown> = {
    findings: [kept],
    rejectedFindings: [dropped],
  };
  await adversaryTrapsSubStage({ ...fakeCtx } as Ctx, deps, {}, state as never);
  const findings = state.findings as Finding[];
  assert.deepEqual(
    findings.map((f) => f.id),
    ["B-1", "TRAP-1"],
    "the trap survives: the ledger is not in the dedupe pool",
  );
  assert.equal((state.rejectedFindings as unknown[]).length, 1, "the ledger is untouched");
});

test("a trap id the rejected ledger already holds is dropped and logged (BOOP-380, PR #738 O1/O4)", async () => {
  // A restored-state rerun of this stage re-mints TRAP-N ids, and an id
  // the ledger holds may never come back (the BOOP-69 rule). The drop
  // used to be silent — the fresh trap vanished with no log and no
  // count. The collision line is the fix's observable.
  const priorRejected: Finding = {
    id: "TRAP-1",
    expert: "adversary-trap",
    severity: "info",
    title: "prior attempt",
    body: "A previous attempt of this stage died in the re-gate.",
    path: "src/a.ts",
    line: 11,
    rejected_reason: "adversary-trap re-gate: body under 5 words",
    reject_stage: "kill_filter.too_short",
  };
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const deps = {
    log: (stage: string, msg: string, extra?: Record<string, unknown>) =>
      logs.push({ stage, msg, extra }),
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "1" },
  } as unknown as Deps;
  const fresh: Finding = {
    id: "TRAP-1",
    expert: "adversary-trap",
    severity: "follow-up",
    title: "Hidden trap",
    body: "The handler swallows the cancellation error and returns success.",
    path: "src/a.ts",
    line: 10,
    adversaryGenerated: true,
  };
  const state: Record<string, unknown> = {
    findings: [],
    rejectedFindings: [priorRejected],
  };
  await adversaryTrapsSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    { adversaryTrapPass: async () => ({ traps: [fresh], suppressed: 0, ran: true }) },
    state as never,
  );
  assert.deepEqual((state.findings as unknown[]).length, 0, "the collision never re-enters");
  assert.equal((state.rejectedFindings as unknown[]).length, 1, "the ledger is untouched");
  assert.deepEqual(state.adversaryTrapSummary, {
    ran: true,
    generated: 0,
    suppressed: 0,
    rejected: 0,
  });
  assert.ok(
    logs.some(
      (l) =>
        l.stage === "adversary-traps" &&
        l.msg === "trap ids already in the rejected ledger; dropped without re-entering" &&
        Array.isArray(l.extra?.ids) &&
        (l.extra!.ids as string[]).includes("TRAP-1"),
    ),
    "the collision drop is logged with the id",
  );
});

test("a generated trap posts through the normal narrate path (BOOP-380, PR #738 O3)", async () => {
  // The module header promises the trap re-enters the normal pipeline:
  // the narrator consumes it like any finding, the reconciler maps its
  // row, and the inline anchors and posts. The mint-side tests cannot
  // see the far end of that contract; the real narrate stage can.
  const block = anchorBlock(
    ["| F1 | 🟡 Follow-up | `src/foo.ts:10` | Hidden trap |"],
    ['{"id":"F1","path":"src/foo.ts","existing_code":"const absent = 0;","body":"The handler swallows the cancellation error."}'],
  );
  const trap: Finding = {
    id: "TRAP-1",
    expert: "adversary-trap",
    severity: "follow-up",
    title: "Hidden trap",
    body: "The handler swallows the cancellation error and returns success.\n\n(source: adversary trap pass — a finding the first review pass did not surface)",
    path: "src/foo.ts",
    line: 10,
    adversaryGenerated: true,
  };
  const state = await runNarrateStage(
    block,
    [trap],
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
  assert.equal(review.inlineComments.length, 1, "the trap's inline posts");
  assert.equal(review.inlineComments[0]!.path, "src/foo.ts");
  assert.equal(review.inlineComments[0]!.line, 10);
  assert.match(review.summary, /Hidden trap/, "the trap's table row renders");
  assert.doesNotMatch(review.summary, /Adjacent observations/);
});

test("the trap sub-stage shares the adversary switches and a disabled switch spends nothing (BOOP-380, PR #738 F3)", async () => {
  // F3: the zero-spend claim has to be OBSERVED, not implied. Three
  // assertions, each load-bearing:
  //   - the generation transport is never called — the zero-spend claim
  //     itself, which the old assertions never checked;
  //   - the sub-stage's own disabled line is present, and the
  //     post-run "unavailable" line is absent — which is what
  //     discriminates the sub-stage's guard from the pass's identical
  //     one. The double guard is deliberate (it mirrors
  //     adversarySubStage + defaultAdversaryPass), so deleting one
  //     alone is masked by the other; deleting the sub-stage's shows up
  //     here as the unavailable line, deleting the pass's shows up in
  //     the module's own counting test, and deleting the switch wiring
  //     or both guards shows up as a call.
  const calls: Array<string | undefined> = [];
  const logs: Array<{ stage: string; msg: string }> = [];
  const deps = {
    log: (stage: string, msg: string) => logs.push({ stage, msg }),
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "0" },
    callOpenRouter: async (_prompt: string, callOpts: { stage?: string }) => {
      calls.push(callOpts?.stage);
      return { text: JSON.stringify({ traps: [] }), model: "m" };
    },
  } as unknown as Deps;
  const state: Record<string, unknown> = { findings: [], rejectedFindings: [] };
  await adversaryTrapsSubStage({ ...fakeCtx } as Ctx, deps, {}, state as never);
  assert.deepEqual((state.findings as unknown[]).length, 0);
  assert.deepEqual(state.adversaryTrapSummary, {
    ran: false,
    generated: 0,
    suppressed: 0,
    rejected: 0,
  });
  assert.deepEqual(calls, [], "a disabled switch spends no generation call");
  assert.ok(
    logs.some((l) => l.stage === "adversary-traps" && l.msg === "disabled; nothing generated"),
    "the sub-stage's own guard short-circuits before the pass runs",
  );
  assert.ok(
    !logs.some((l) => l.msg === "trap pass unavailable; nothing generated"),
    "the pass itself never ran, so its unavailable line is absent",
  );
});

test("narrate folds snippet comments when scope resolution fails (BOOP-357)", async () => {
  // A failed scope is not a licence to guess: every snippet comment is
  // folded to the line-0 sentinel and the finding stays visible in the
  // summary's folded section.
  const block = anchorBlock(
    ["| B1 | 🔴 Blocking | `src/foo.ts:10` | guess me |"],
    ['{"id":"B1","path":"src/foo.ts","existing_code":"const absent = 0;","body":"guess me"}'],
  );
  const state = await runNarrateStage(
    block,
    [
      { id: "B-1", expert: "stub-expert", severity: "blocking", title: "guess me", body: "The snippet cannot be resolved because the scope could not be established.", path: "src/foo.ts", line: 10 },
    ],
    { ...fakeCtx },
    {
      // Fail only the scope's changed-file read. The anchoring diff
      // fetch still succeeds, so a removed fold branch would try to
      // post against the unscoped result instead of folding.
      execFile: async (cmd: string, args: string[]) => {
        if (args.includes("--name-only")) throw new Error("git name-only failed");
        if (cmd === "git" && args[0] === "diff") return { stdout: ANCHOR_DIFF };
        return { stdout: "" };
      },
    },
  );
  const review = reviewAfterNarrate(state);
  assert.equal(review.inlineComments.length, 0);
  assert.match(review.summary, /Findings without a resolved anchor/);
  assert.match(review.summary, /guess me/);
  assert.equal(state.unanchoredInlineCount, 1);
  // BOOP-356: the folded rows land on State for the artifact writer.
  // This fold ran without a resolvable scope, so the row carries no
  // path-in-diff marker — unknown, not "out of diff".
  assert.deepEqual(state.unanchoredInlines, [
    { path: "src/foo.ts", body: "guess me", narratorId: "B1" },
  ]);
  assertRowsJoinFindings(
    (state.unanchoredInlines ?? []) as Array<{ narratorId?: string }>,
    (state.findings ?? []) as Array<{ id: string }>,
  );
});

test("narrate normalizes the adjacent exclusion's tag spellings (BOOP-361 review round 2, F2)", async () => {
  // A row spelled `b1` and an inline tagged `B-1` name the same
  // finding. The exclusion normalizes both sides through the shared
  // parser — the same resolution the record filter reads — so the
  // spelling mismatch cannot double-render the finding through the
  // route.
  const block = anchorBlock(
    ["| b1 | 🔴 Blocking | `src/bar.ts:1` | out of scope |"],
    ['{"id":"B-1","path":"src/bar.ts","existing_code":"const absent = 0;","body":"fold me"}'],
  );
  const state = await runNarrateStage(
    block,
    [
      { id: "B-1", expert: "stub-expert", severity: "blocking", title: "out of scope", body: "The out-of-scope snippet cannot be anchored.", path: "src/bar.ts", line: 1 },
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
  // The row demotes (its anchor sits outside the set) and the comment
  // is skipped through the normalized id: one bullet, no fold section,
  // and the comment body never renders beside the canonical body.
  assert.match(review.summary, /## Adjacent observations/);
  assert.match(review.summary, /- `src\/bar\.ts` — The out-of-scope snippet cannot be anchored\./);
  const adjacentAt = review.summary.indexOf("## Adjacent observations");
  const nextHeading = review.summary.indexOf("\n## ", adjacentAt + 1);
  const section = review.summary.slice(
    adjacentAt,
    nextHeading === -1 ? review.summary.length : nextHeading,
  );
  assert.equal(
    section.split("\n").filter((l) => l.startsWith("- ")).length,
    1,
    "the finding renders once under the section",
  );
  assert.doesNotMatch(review.summary, /fold me/);
  assert.doesNotMatch(review.summary, /Findings without a resolved anchor/);
  assert.equal(state.unanchoredInlineCount, 1);
  // The record contract: the moved finding renders adjacent, so the
  // dedupe record stays empty.
  assert.deepEqual(state.dedupeRecord, []);
});

test("narrate splits a postable guess from an out-of-scope finding routed to Adjacent observations (BOOP-357, BOOP-361)", async () => {
  // The realistic mixed shape: one in-scope snippet guesses a line, one
  // out-of-scope snippet cannot anchor at all. Both buckets and the
  // recorded unanchored count must stay distinct — and BOOP-361 moves
  // the out-of-scope bucket to "Adjacent observations": the fold
  // section's presented table derives a tier badge from the id prefix,
  // and no tier applies to a file this PR does not change.
  const block = anchorBlock(
    [
      "| B1 | 🔴 Blocking | `src/foo.ts:10` | guess row |",
      "| F1 | 🟡 Follow-up | `src/bar.ts:1` | fold me |",
    ],
    [
      '{"id":"B1","path":"src/foo.ts","existing_code":"const absent = 0;","body":"guess body"}',
      '{"id":"F1","path":"src/bar.ts","existing_code":"const alsoAbsent = 0;","body":"fold me"}',
    ],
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
  assert.equal(review.inlineComments[0]!.line, 10);
  // The in-scope finding tiers as today; the out-of-scope one renders
  // once, under "Adjacent observations", carrying the canonical body and
  // neither a tier cell nor its tier-prefixed id.
  assert.match(review.summary, /\|\s*B1\s*\|/);
  assert.match(review.summary, /## Adjacent observations/);
  assert.match(review.summary, /- `src\/bar\.ts` — The out-of-scope snippet cannot be anchored\./);
  assert.doesNotMatch(review.summary, /Findings without a resolved anchor/);
  assert.doesNotMatch(review.summary, /Follow-up/);
  // The single-render contract (BOOP-361 review, B1): the finding
  // renders exactly once, through the reconciler's moved row. A broken
  // alreadyAdjacent check would route the comment as well and add a
  // second bullet; a broken demotion would leave the tiered row in the
  // table. Both shapes put the narrator's comment body or the tier back
  // into the summary, so the bullet count and the comment body's
  // absence pin what the positive matches above cannot.
  const adjacentAt = review.summary.indexOf("## Adjacent observations");
  const nextHeading = review.summary.indexOf("\n## ", adjacentAt + 1);
  const section = review.summary.slice(
    adjacentAt,
    nextHeading === -1 ? review.summary.length : nextHeading,
  );
  assert.equal(
    section.split("\n").filter((l) => l.startsWith("- ")).length,
    1,
    "the finding renders once under the section",
  );
  assert.doesNotMatch(
    review.summary,
    /fold me/,
    "the narrator's comment body does not render beside the canonical body",
  );
  assert.equal(state.unanchoredInlineCount, 1);
  // BOOP-356: the folded row still reaches State with the resolved
  // path-in-diff marker — the artifact records the anchoring truth even
  // when the summary renders the finding in the adjacent section.
  assert.deepEqual(state.unanchoredInlines, [
    { path: "src/bar.ts", body: "fold me", narratorId: "F1", pathInDiff: false },
  ]);
  assertRowsJoinFindings(
    (state.unanchoredInlines ?? []) as Array<{ narratorId?: string }>,
    (state.findings ?? []) as Array<{ id: string }>,
  );
});

test("narrate exposes an in-diff fold as a structured row with the path-in-diff marker (BOOP-356)", async () => {
  // The BOOP-356 exit criterion: a local run on an in-diff finding
  // whose snippet did not match exposes it structurally, not only in
  // prose. Post-BOOP-357 the general in-diff snippet miss stays
  // postable at a guessed line; the case that still folds is an
  // in-diff file with no postable new-side line (deletion-only). Its
  // row must reach State with pathInDiff: true, so the artifact names
  // it as a real-file finding rather than leaving it in prose.
  const block = anchorBlock(
    ["| B1 | 🔴 Blocking | `src/deleted.ts:10` | drop me |"],
    ['{"id":"B1","path":"src/deleted.ts","existing_code":"const nothing = 0;","body":"drop me"}'],
  );
  const state = await runNarrateStage(
    block,
    [
      { id: "B-1", expert: "stub-expert", severity: "blocking", title: "drop me", body: "The snippet did not match and the file has no postable line.", path: "src/deleted.ts", line: 10 },
    ],
    {
      ...fakeCtx,
      scope: {
        range: `main...${fakeCtx.prHeadSha}`,
        changedFiles: ["src/deleted.ts"],
        crossChecked: false,
      },
    },
    {
      execFile: async (cmd: string, args: string[]) =>
        cmd === "git" && args[0] === "diff" ? { stdout: DELETION_ONLY_DIFF } : { stdout: "" },
    },
  );
  const review = reviewAfterNarrate(state);
  assert.equal(review.inlineComments.length, 0);
  assert.match(review.summary, /Findings without a resolved anchor/);
  assert.match(review.summary, /drop me/);
  assert.equal(state.unanchoredInlineCount, 1);
  assert.deepEqual(state.unanchoredInlines, [
    {
      path: "src/deleted.ts",
      narratorId: "B1",
      body: "drop me",
      pathInDiff: true,
    },
  ]);
  assertRowsJoinFindings(
    (state.unanchoredInlines ?? []) as Array<{ narratorId?: string }>,
    (state.findings ?? []) as Array<{ id: string }>,
  );
});
