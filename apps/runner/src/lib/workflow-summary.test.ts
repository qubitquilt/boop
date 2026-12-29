import { test } from "node:test";
import assert from "node:assert/strict";

import {
  STAGES,
  REVIEW_SUB_STAGES,
  runSubWorkflow,
  statusStageFor,
  checklistUpdatesForStage,
  checkpointSubStage,
} from "./workflow.ts";
import { affectedTestsMessage } from "./setup.ts";
import { buildAgentTools } from "./tools.ts";
import { selectRuleBindings } from "./rules/rules.ts";
import type { Ctx } from "../types.ts";
import { recordingDeps, fakeOctokit, fakeCtx, fakeReview, scopeOf, rulesDeps, toolName, promptAdvertises, tokenadeIndexDeps, GIT_SYMBOLS, runStructuralContext, productionRunnerCtx, LEARNINGS_DOC, runLearnings, runReflectionStage, runMinedRulesMinerStage, anchorBlock, runNarrateStage } from "./workflow_test_helpers.ts";


test("rules sub-stage binds the rule catalog to the selected files (BOOP-305)", async () => {
  const deps = rulesDeps();
  const ctx: any = { ...fakeCtx, featureFlags: { language_rules: true } };
  const state: any = {
    passed: [],
    sub: {},
    selection: { reviewedPaths: ["src/app.ts", "cmd/main.go", "README.md"] },
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "rules")!;
  await stage.run(ctx, deps as never, {} as never, state);
  // The bindings name the language and the file it won. A selected
  // file no rule claims (README.md) is simply not in the layer.
  assert.deepEqual(
    ctx.ruleBindings.map((b: { language: string; paths: string[] }) => [
      b.language,
      b.paths,
    ]),
    [
      ["go", ["cmd/main.go"]],
      ["typescript", ["src/app.ts"]],
    ],
  );
  assert.equal(state.ruleCatalog.files.length, 2);
});

test("a chunk narrows the rule layer the way the selection does (BOOP-305)", async () => {
  // The sub-stage binds the rules against the selection's REVIEWED
  // paths; a chunk narrows them through the selection's DECISIONS.
  // Two projections of the same object, and if they ever normalize
  // differently every chunk narrows to zero bindings — the language
  // layer vanishes, and only a log line says so.
  //
  // The fixture carries a real selection: both projections, the same
  // paths, and the decisions the chunk plan reads.
  const deps = rulesDeps({ env: { BOOP_CHUNK_MAX_FILES: "1" } });
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo", configSrc: "/config" },
    featureFlags: { language_rules: true, chunking: true },
  };
  const state: any = {
    passed: [],
    sub: {},
    selection: {
      range: "main...head",
      decisions: [
        { path: "src/app.ts", willReview: true, reason: "review", changedLines: 10 },
        { path: "cmd/main.go", willReview: true, reason: "review", changedLines: 10 },
      ],
      reviewedPaths: ["src/app.ts", "cmd/main.go"],
      excludedDecisions: [],
    },
  };
  const rulesStage = REVIEW_SUB_STAGES.find((s) => s.id === "rules")!;
  await rulesStage.run(ctx, deps as never, {} as never, state);
  assert.equal(ctx.ruleBindings.length, 2, "both languages bind");

  // The chunked dispatch: each chunk carries the layer for its own
  // files, and only those.
  const chunkPaths: string[][] = [];
  const dispatchStage = REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!;
  await dispatchStage.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async (_names: string[], _c: unknown, _d: unknown, shared: any) => {
        chunkPaths.push(shared.chunkPaths);
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(chunkPaths.length, 2, "the change set must be split into two chunks");
  // A chunk's layer is the layer narrowed to the chunk's files. The Go
  // chunk carries no TypeScript checklist, and the TypeScript chunk
  // carries no Go one.
  const layers = chunkPaths.map((paths) => ({
    paths,
    languages: selectRuleBindings(ctx.ruleBindings, paths).map(
      (b: { language: string }) => b.language,
    ),
  }));
  assert.deepEqual(layers, [
    { paths: ["src/app.ts"], languages: ["typescript"] },
    { paths: ["cmd/main.go"], languages: ["go"] },
  ]);
});

test("rules sub-stage is inert when the flag is off (BOOP-305)", async () => {
  const deps = rulesDeps();
  const ctx: any = { ...fakeCtx, featureFlags: {} };
  const state: any = {
    passed: [],
    sub: {},
    selection: { reviewedPaths: ["src/app.ts"] },
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "rules")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.equal(ctx.ruleBindings, undefined);
  assert.equal(state.ruleCatalog, undefined);
  // The skip is visible: an operator reads one line and knows the
  // layer did not run.
  assert.ok(
    deps.calls.log.some((c: { stage: string; msg: string }) =>
      c.stage === "rules" && /flag off/.test(c.msg)),
  );
});

test("rules sub-stage is inert without a selection (BOOP-305)", async () => {
  // The scope comes from the selection. Without one there is nothing
  // to resolve against, and the layer must not guess a file list.
  const deps = rulesDeps();
  const ctx: any = { ...fakeCtx, featureFlags: { language_rules: true } };
  const state: any = { passed: [], sub: {} };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "rules")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.equal(ctx.ruleBindings, undefined);
});

test("summary stage appends the deterministic coverage footer (BOOP-297)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: fakeReview(),
    selection: {
      range: "main...x",
      rangeResolved: true,
      decisions: [
        { path: "src/app.ts", willReview: true, reason: "review" },
        { path: "logo.png", willReview: false, reason: "binary" },
      ],
      reviewedPaths: ["src/app.ts"],
      excludedDecisions: [{ path: "logo.png", willReview: false, reason: "binary" }],
    },
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.match(body, /\*\*Coverage:\*\* 1 of 2 changed files reviewed/);
  assert.match(body, /`logo\.png` — binary file/);
});

test("summary stage appends the degraded note when selection did not run (BOOP-297)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: fakeReview(),
    selectionDegradedReason: "git could not diff any candidate range (main...x)",
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.match(body, /\*\*Coverage:\*\* the deterministic file selector did not run/);
  assert.match(body, /git could not diff any candidate range/);
  assert.match(body, /Every changed file was in scope/);
});

test("summary stage stamps the degraded marker on an incomplete review (BOOP-1128)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: fakeReview(),
    selectionDegradedReason: "git could not diff any candidate range (main...x)",
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.match(body, /<!-- boop-head-sha:/);
  assert.match(body, /<!-- boop-review-degraded: selection degraded -->/);
  // The legacy template body also disqualifies an anchor even when
  // state did not record the failure.
  const legacyOcto = fakeOctokit();
  const legacyState: any = {
    passed: [],
    sub: {},
    octokit: legacyOcto,
    review: {
      ...fakeReview(),
      summary: "The multi-expert review could not run to completion. This is not an approval.",
    },
  };
  await stage.run(ctx, deps as never, {} as never, legacyState);
  assert.match(legacyOcto.calls.createComment[0]?.body as string, /<!-- boop-review-degraded: expert dispatch failed -->/);
});

test("summary stage does not stamp the degraded marker on a complete review (BOOP-1128)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: fakeReview(),
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.match(body, /<!-- boop-head-sha:/);
  assert.doesNotMatch(body, /boop-review-degraded/);
});

test("summary stage never appends two coverage footers (BOOP-297)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: {
      ...fakeReview(),
      summary: "## TL;DR\nLooks good.\n\n> **Coverage:** already stated.",
    },
    selection: {
      range: "main...x",
      rangeResolved: true,
      decisions: [
        { path: "src/app.ts", willReview: true, reason: "review" },
        { path: "logo.png", willReview: false, reason: "binary" },
      ],
      reviewedPaths: ["src/app.ts"],
      excludedDecisions: [{ path: "logo.png", willReview: false, reason: "binary" }],
    },
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  const marks = body.split("**Coverage:**").length - 1;
  assert.equal(marks, 1, "the footer must not stack");
  assert.equal((deps.calls.log as Array<{ msg: string }>).some((l) => l.msg.includes("already present")), true);
});

test("summary stage appends the real footer even when narrator prose says 'Coverage:' (BOOP-297)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: {
      ...fakeReview(),
      // Bare marker in prose, NOT the rendered blockquote line. The old
      // substring guard let this suppress the real footer.
      summary: "## TL;DR\nI checked **Coverage:** only for the changed lines.",
    },
    selection: {
      range: "main...x",
      rangeResolved: true,
      decisions: [
        { path: "src/app.ts", willReview: true, reason: "review" },
        { path: "logo.png", willReview: false, reason: "binary" },
      ],
      reviewedPaths: ["src/app.ts"],
      excludedDecisions: [{ path: "logo.png", willReview: false, reason: "binary" }],
    },
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.match(body, /> \*\*Coverage:\*\* 1 of 2 changed files reviewed/);
});

test("summary stage skips the degraded note when one is already present (BOOP-297)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: {
      ...fakeReview(),
      summary: "## TL;DR\nLooks good.\n\n> **Coverage:** the deterministic file selector did not run (already stated).",
    },
    selectionDegradedReason: "git could not diff any candidate range (main...x)",
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.equal(body.split("**Coverage:**").length - 1, 1, "the degraded note must not stack");
  assert.equal(
    (deps.calls.log as Array<{ msg: string }>).some((l) => l.msg.includes("already present")),
    true,
  );
});

test("summary stage appends the degraded note past bare-marker narrator prose (BOOP-297)", async () => {
  // Revert-failing for the degraded arm: the old substring guard would
  // see the bare marker in prose and suppress the note. The anchored
  // guard must append it, so the marker count rises from one (prose) to
  // two (prose + the rendered blockquote note).
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: {
      ...fakeReview(),
      summary: "## TL;DR\nI checked **Coverage:** only for the changed lines.",
    },
    selectionDegradedReason: "git could not diff any candidate range (main...x)",
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.equal(body.split("**Coverage:**").length - 1, 2);
  assert.match(body, /> \*\*Coverage:\*\* the deterministic file selector did not run/);
});

// --- BOOP-471: the summary stage demotes the pre-existing findings' ---

// The gate stamps a finding whose flagged code is unchanged at base;
// the stamped finding STAYS a kept finding (the maintainer's
// 2026-11-03 decision — the narrator saw it and the benchmark's
// serialization-as-usual carries it), and the summary stage moves its
// presentation: the Findings-table row leaves, the labeled
// "Pre-existing code" section arrives.
const PRE471_TABLE = [
  "## Findings",
  "",
  "| ID | Tier | File : Line | Summary |",
  "| -- | ---- | ----------- | ------- |",
  "| B1 | 🔴 Blocking | `src/extract.go:40` | old defect |",
  "| B2 | 🔴 Blocking | `src/new.go:7` | new defect |",
  "",
].join("\n");

function pre471Finding(over: Record<string, unknown> = {}) {
  return {
    id: "pre-1",
    expert: "security",
    severity: "blocking",
    title: "old defect",
    body: "the extraction does not canonicalize the target path",
    path: "src/extract.go",
    line: 40,
    preExisting: true,
    preExistingReason: "flagged code present at base abc1234 (matched base line 3)",
    ...over,
  };
}

test("summary stage demotes the stamped findings' rows into the pre-existing section (BOOP-471)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: {
      ...fakeReview(),
      summary: `## TL;DR\nLooks good.\n\n${PRE471_TABLE}`,
    },
    findings: [
      pre471Finding(),
      {
        id: "kept-1",
        expert: "security",
        severity: "blocking",
        title: "new defect",
        body: "the new call site mishandles the empty list",
        path: "src/new.go",
        line: 7,
      },
    ],
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  // The labeled section carries the demoted finding — the wording
  // states only what the mechanism knows.
  assert.ok(body.includes("Pre-existing code (unchanged at the base commit"), body);
  assert.match(body, /- `pre-1` \(src\/extract\.go\) old defect/);
  assert.match(body, /may still worsen/);
  assert.doesNotMatch(body, /did not introduce|not introduced/);
  // The stamped row left the Findings table; the kept row stayed. The
  // demoted finding renders exactly once (in the section).
  assert.ok(!/src\/extract\.go:40/.test(body), "the demoted row's path:line must be gone");
  assert.equal(body.split("old defect").length - 1, 1);
  assert.match(body, /new defect/);
});

test("summary stage renders the section even when the narrator wrote no row for the stamped finding (BOOP-471)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: {
      ...fakeReview(),
      summary: `## TL;DR\nLooks good.\n\n${PRE471_TABLE}`,
    },
    findings: [
      // The stamped finding has no row in the table above (the
      // narrator folded it into prose or wrote none).
      pre471Finding({ title: "orphan pre-existing defect" }),
      {
        id: "kept-1",
        expert: "security",
        severity: "blocking",
        title: "new defect",
        body: "b",
        path: "src/new.go",
        line: 7,
      },
    ],
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.ok(body.includes("Pre-existing code (unchanged at the base commit"), body);
  assert.match(body, /- `pre-1` \(src\/extract\.go\) orphan pre-existing defect/);
  // The unattributable row is never dropped (doubt keeps): B2's row stays.
  assert.match(body, /\*\*new defect\*\*/);
});

test("a stamped finding the fold section already renders is not rendered twice (BOOP-471)", async () => {
  // BOOP-438: the anchor resolver folded the stamped finding's inline
  // (unanchorable) at narrate; the fold section renders it. The
  // pre-existing section must not render it a second time.
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: {
      ...fakeReview(),
      summary: [
        "## TL;DR",
        "Looks good.",
        "",
        "## Findings without a resolved anchor",
        "",
        "These findings could not be anchored to a line in the diff. They are listed here so they are not lost; no line was guessed.",
        "",
        "- `B1` (src/extract.go) the extraction does not canonicalize the target path",
      ].join("\n"),
    },
    findings: [pre471Finding({ title: "old defect" })],
    dedupeRecord: [
      { id: "pre-1", path: "src/extract.go", line: 0, foldedInto: null, method: "anchorless-fold" },
    ],
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.ok(!body.includes("Pre-existing code"), body);
  assert.match(body, /Findings without a resolved anchor/);
  assert.equal(body.split("canonicalize").length - 1, 1);
});

test("summary stage appends nothing when no finding is stamped (BOOP-471)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: {
      ...fakeReview(),
      summary: `## TL;DR\nLooks good.\n\n${PRE471_TABLE}`,
    },
    findings: [
      {
        id: "kept-1",
        expert: "security",
        severity: "blocking",
        title: "new defect",
        body: "b",
        path: "src/new.go",
        line: 7,
      },
    ],
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.ok(!body.includes("Pre-existing code"), body);
  // The kept finding's row survives the presented rewrite.
  assert.match(body, /\*\*new defect\*\*/);
});

// --- BOOP-471 round 2: the fold interaction through the composition -----

// The narrate→summary two-stage case (PR #835 review round 2, F1's
// second half): a stamped finding whose inline the anchor resolver
// ACTUALLY folded (the snippet matches nothing) — the fold is produced
// by the resolver, not a seeded dedupeRecord. The summary stage must
// skip the pre-existing section for it (the fold section already
// renders it), so the finding renders exactly once.
//
// The fold shape is the resolver's own rule: the flagged file is in the
// changed set (so it is not routed to Adjacent observations) but its
// diff hunks are deletion-only (no postable new-side line to guess),
// which is the resolver's genuinely-unanchorable case. The flagged
// window itself is intact at HEAD and unchanged at base, so the gate
// stamps it.
test("a stamped finding the resolver folded renders once, unlabeled (BOOP-471)", async () => {
  // Base: nine lines, the flagged defect at line 5. Head: the PR
  // deleted lines 8-9 (the diff's deletion-only hunk); the flagged
  // window (lines 3-7) is intact and unchanged → stamped.
  const legacyBase = [
    "const legacyOne = 1;",
    "const legacyTwo = 2;",
    "const legacyThree = 3;",
    "const legacyFour = 4;",
    "const legacyDefect = unreleased();",
    "const legacySix = 6;",
    "const legacySeven = 7;",
    "const legacyEight = 8;",
    "const legacyNine = 9;",
  ].join("\n");
  const legacyHead = [
    "const legacyOne = 1;",
    "const legacyTwo = 2;",
    "const legacyThree = 3;",
    "const legacyFour = 4;",
    "const legacyDefect = unreleased();",
    "const legacySix = 6;",
    "const legacySeven = 7;",
  ].join("\n");
  const diff = [
    "diff --git a/src/new.ts b/src/new.ts",
    "--- a/src/new.ts",
    "+++ b/src/new.ts",
    "@@ -10,3 +10,4 @@",
    " const a = 1;",
    "+const inserted = true;",
    " const b = 2;",
    " const c = 3;",
    "diff --git a/src/legacy.ts b/src/legacy.ts",
    "--- a/src/legacy.ts",
    "+++ b/src/legacy.ts",
    "@@ -8,2 +8,0 @@",
    "-const legacyEight = 8;",
    "-const legacyNine = 9;",
  ].join("\n");
  const deps = recordingDeps({
    execFile: async (cmd: string, args: string[]) => {
      if (cmd === "git" && args.includes("--name-only")) {
        return { stdout: "src/new.ts\nsrc/legacy.ts\n" };
      }
      if (cmd === "git" && args[0] === "diff") return { stdout: diff };
      if (cmd === "git" && args[0] === "merge-base") {
        return { stdout: "abcdef0123456789abcdef0123456789abcdef01\n" };
      }
      // The gate's base blob read: the legacy file's nine-line base
      // (the head copy lost lines 8-9; the flagged window did not).
      if (cmd === "git" && args[0] === "show") return { stdout: legacyBase };
      return { stdout: "" };
    },
    fs: {
      readFile: async (p: string) =>
        p.endsWith("legacy.ts")
          ? legacyHead
          : "const a = 1;\nconst b = 2;\nconst c = 3;\n",
    },
  });
  const overrides = {
    pickExperts: () => ["stub-expert"],
    runExperts: async () => [
      {
        id: "B-1",
        expert: "stub-expert",
        severity: "blocking" as const,
        title: "rename",
        body: "The rename hides a mutation the caller cannot see.",
        path: "src/new.ts",
        line: 13,
      },
      {
        id: "F-1",
        expert: "stub-expert",
        severity: "follow-up" as const,
        title: "legacy defect",
        body: "The legacy call site never releases the acquired resource.",
        path: "src/legacy.ts",
        line: 5,
      },
    ],
    gather: (f: unknown[]) => f,
    metaReview: async () => ({ reDispatch: [] }),
    runNarrator: async () => ({
      summary: [
        "## TL;DR",
        "A body long enough to clear the parser's two-hundred-byte shape check, " +
          "with a heading and a findings table so the structure guard accepts it.",
        "",
        "## Findings",
        "",
        "| ID | Tier | File : Line | Summary |",
        "|----|------|-------------|---------|",
        "| B1 | 🔴 Blocking | `src/new.ts:13` | rename |",
        "| F1 | 🟡 Follow-up | `src/legacy.ts:5` | legacy defect |",
      ].join("\n"),
      inlineComments: [
        // The stamped finding's snippet matches nothing: the resolver
        // folds it (the fold this test needs, produced upstream). B1's
        // snippet anchors against the diff hunk.
        {
          path: "src/new.ts",
          line: 13,
          body: "rename this",
          narratorId: "B1",
          existingCode: "const c = 3;",
        },
        {
          path: "src/legacy.ts",
          line: 5,
          body: "legacy defect",
          narratorId: "F1",
          existingCode: "const not_here = 0;",
        },
      ],
      confidence: "high" as const,
    }),
  };
  const octo = fakeOctokit();
  const state: any = {
    passed: [],
    sub: {},
    providerApiKey: "fake",
    octokit: octo,
  };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides as never, state);

  // The gate stamped F-1 and the stamp survived the narrate path; the
  // resolver folded F1's inline (the fold section carries it, the
  // findings table lost the row, and the record names the fold).
  const kept = state.findings as Array<{ id: string; preExisting?: boolean; preExistingReason?: string }>;
  assert.equal(kept[1]?.id, "F-1");
  assert.equal(kept[1]?.preExisting, true, "the gate's stamp must survive the narrate path");
  assert.match(
    (state.review as { summary: string }).summary,
    /Findings without a resolved anchor/,
  );
  const record = (state.dedupeRecord as Array<{ id: string; method: string }>) ?? [];
  assert.deepEqual(
    record.filter((e) => e.method === "anchorless-fold").map((e) => e.id),
    ["F-1"],
    "the fold must be the resolver's, not a seeded record",
  );

  // The summary stage: the stamped finding is already rendered by the
  // fold section, so the pre-existing section must not render.
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run({ ...fakeCtx }, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.ok(!body.includes("Pre-existing code"), body);
  assert.match(body, /Findings without a resolved anchor/);
  assert.match(body, /legacy defect/);
  assert.equal(body.split("legacy defect").length - 1, 1, "single render");
});

// --- BOOP-471: the id-less stamp fails open, visibly ----------------------

// PR #835 review sf-idless: a stamped finding without an id is
// invisible to both consumers — the finding keeps its table row and
// posts its inline (the pre-BOOP-471 behavior, fail open) — and the
// fail-open must not be silent. The summary stage logs it.
test("an id-less stamped finding keeps its row, renders no section, and is logged (BOOP-471)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: {
      ...fakeReview(),
      summary: `## TL;DR\nLooks good.\n\n${PRE471_TABLE}`,
    },
    findings: [
      // Stamped, id-less: the gate never writes this shape; a writer
      // outside the gate would. The predicate skips it, so the row
      // stays and no section renders — and the skip is logged.
      { ...pre471Finding(), id: undefined },
      {
        id: "kept-1",
        expert: "security",
        severity: "blocking",
        title: "new defect",
        body: "b",
        path: "src/new.go",
        line: 7,
      },
    ],
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.ok(!body.includes("Pre-existing code"), body);
  // The unattributable row is never dropped (doubt keeps).
  assert.match(body, /\*\*old defect\*\*/);
  const errs = deps.calls.errlog as Array<{ stage: string; msg: string }>;
  assert.ok(
    errs.some(
      (e) =>
        e.stage === "summary" &&
        /carries no id/.test(e.msg) &&
        /presentation demotion skips it/.test(e.msg),
    ),
    JSON.stringify(errs),
  );
});

test("summary stage posts the TL;DR gate's appended row with its location (BOOP-80)", async () => {
  // Composition test: narration appends the canonical row because the
  // TL;DR names a blocker with no table row, and the summary stage posts
  // it. The placement check must keep the row's location because the
  // row is runner-owned evidence, not narrator prose.
  const block = [
    "=== SUMMARY ===",
    "## TL;DR",
    "",
    "The blocking bug is the compile supersede at `internal/compile/compile.go:88`. " +
      "This sentence exists to clear the parser's two-hundred-byte shape floor for the review body.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "",
    "=== INLINE COMMENTS ===",
    "",
    "=== CONFIDENCE ===",
    "low",
    "=== END ===",
  ].join("\n");
  const findings = [
    {
      id: "supersede-1",
      expert: "correctness",
      severity: "blocking" as const,
      title: "Compile supersede drops the earlier declaration",
      body: "The earlier declaration is dropped.",
      path: "internal/compile/compile.go",
      line: 88,
    },
  ];
  const state: any = await runNarrateStage(block, findings, { ...fakeCtx });
  assert.match(
    state.review.summary,
    /\| B1 \| 🔴 Blocking \| `internal\/compile\/compile\.go:88` \|/,
    "narration appends the row",
  );
  assert.deepEqual(state.severityClaimRows, [
    { path: "internal/compile/compile.go", line: 88 },
  ]);

  const octo = fakeOctokit();
  state.octokit = octo;
  state.passed = [];
  state.sub = {};
  const deps = recordingDeps();
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run({ ...fakeCtx } as never, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  const row = body.split("\n").find(
    (line) =>
      line.trim().startsWith("|") &&
      line.includes("internal/compile/compile.go:88"),
  );
  assert.ok(row, "the posted body carries the appended row");
  assert.match(row, /Compile supersede drops the earlier declaration/);
});

test("summary stage posts a TL;DR-named out-of-scope blocker as an Adjacent bullet (BOOP-80/BOOP-361)", async () => {
  const block = [
    "=== SUMMARY ===",
    "## TL;DR",
    "",
    "The blocking bug is in `internal/unchanged.go:10`. This sentence exists to " +
      "clear the parser's two-hundred-byte shape floor for the review body.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "",
    "=== INLINE COMMENTS ===",
    "",
    "=== CONFIDENCE ===",
    "low",
    "=== END ===",
  ].join("\n");
  const findings = [
    {
      id: "unchanged-1",
      expert: "correctness",
      severity: "blocking" as const,
      title: "An unchanged-file concern",
      body: "The unchanged file has a concern.",
      path: "internal/unchanged.go",
      line: 10,
    },
  ];
  const state: any = await runNarrateStage(block, findings, {
    ...fakeCtx,
    scope: {
      range: `main...${fakeCtx.prHeadSha}`,
      changedFiles: ["internal/compile/compile.go"],
      crossChecked: false,
    },
  });
  assert.match(state.review.summary, /## Adjacent observations/);
  assert.equal(state.severityClaimRows, undefined);

  const octo = fakeOctokit();
  state.octokit = octo;
  state.passed = [];
  state.sub = {};
  const deps = recordingDeps();
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run({ ...fakeCtx } as never, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.match(body, /## Adjacent observations/);
  const adjacentLine = body.split("\n").find((line) =>
    line.includes("internal/unchanged.go"),
  );
  assert.ok(adjacentLine, "the out-of-scope finding is posted");
  assert.match(adjacentLine, /^\s*-\s+`internal\/unchanged\.go`/);
  assert.equal(adjacentLine.trim().startsWith("|"), false);
});

test("summary stage records summaryLint report and appends unrepairable lint gaps to coverageGaps (BOOP-83)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: {
      ...fakeReview(),
      summary: "## TL;DR\nSupersede itself (``) is append-only, and legacy () shadows rows.",
    },
    coverageGaps: ["existing gap"],
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);

  const body = octo.calls.createComment[0]?.body as string;
  assert.doesNotMatch(body, /\(``\)|\(\)/);
  assert.equal(state.summaryLint?.hits, 2);
  assert.equal(state.summaryLint?.unrepairable, 2);
  assert.equal(state.summaryLint?.samples.length, 2);
  assert.ok(
    (state.coverageGaps as string[]).includes("existing gap"),
    "existing coverage gaps must be preserved",
  );
  assert.ok(
    (state.coverageGaps as string[]).some((g) => g.startsWith("summary lint:")),
    "unrepairable lint hit must surface in state.coverageGaps",
  );
  assert.ok(
    (deps.calls.errlog as Array<{ stage: string }>).some((e) => e.stage === "summary-lint"),
    "unrepairable lint hit must log loudly to errlog",
  );
});
