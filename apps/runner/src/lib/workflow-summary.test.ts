import { test } from "node:test";
import assert from "node:assert/strict";

import {
  STAGES,
  REVIEW_SUB_STAGES,
  statusStageFor,
  checklistUpdatesForStage,
  checkpointSubStage,
} from "./workflow.ts";
import { affectedTestsMessage } from "./setup.ts";
import { buildAgentTools } from "./tools.ts";
import { selectRuleBindings } from "./rules/rules.ts";
import type { Ctx } from "../types.ts";
import { recordingDeps, fakeOctokit, fakeCtx, fakeReview, scopeOf, rulesDeps, toolName, promptAdvertises, codeGraphDeps, GIT_SYMBOLS, runCodeGraph, productionRunnerCtx, LEARNINGS_DOC, runLearnings, runReflectionStage, runMinedRulesMinerStage } from "./workflow_test_helpers.ts";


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
  const dispatchStage = REVIEW_SUB_STAGES.find((s) => s.id === "dispatch")!;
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
