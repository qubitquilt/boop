import { test, after as t_after } from "node:test";
import assert from "node:assert/strict";

import {
  STAGES,
  REVIEW_SUB_STAGES,
  runStages,
  runSubWorkflow,
  checklistUpdatesForStage,
} from "./workflow.ts";
import { configureDispatchCeiling } from "./experts/registry.ts";
import { renderChunkCoverage } from "./chunking.ts";
import { pickModel } from "./agents_config.ts";
import { makeArtifactRecorder } from "../../scripts/artifact-octokit.ts";
import { writeArtifact } from "../../scripts/artifact-writer.ts";
import type { Finding } from "../types.ts";
import { recordingDeps, fakeOctokit, fakeCtx, fakeReview, runStructuralContext, LEARNINGS_DOC, runLearnings, retriggerStage, runFraming, ANCHOR_DIFF, DELETION_ONLY_DIFF, anchorBlock, reviewAfterNarrate, runNarrateStage, chunkSelection, ROUTING_BANDS, overflowFixtureState, LONG_TLDR, type AnchorFinding } from "./workflow_test_helpers.ts";
import { compareCodeUnit } from "./strings.ts";


test("an oversized change set is reviewed in chunks (BOOP-300)", async () => {
  const paths = ["a.ts", "b.ts", "c.ts", "d.ts"];
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  const deps = recordingDeps({ env: { BOOP_CHUNK_MAX_FILES: "2" } });
  const state: any = {
    selection: chunkSelection(paths),
    // Hand-seeded (BOOP-68): every chunk's ctx must carry the block.
    priorAdjudicationsBlock:
      "## Prior adjudications (from earlier Boop reviews of this PR)\n" +
      "\n" +
      "- F2 · still open · seeded ground (src/x.ts:1)",
  };
  const scopes: string[][] = [];
  const chunkCtxs: Array<Record<string, unknown> | null> = [];
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async (_names: string[], c: unknown, _d: unknown, shared: any) => {
        scopes.push(shared.chunkPaths);
        chunkCtxs.push(c as Record<string, unknown>);
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(scopes.length, 2, "the change set must be split into two chunks");
  assert.deepEqual(scopes[0], ["a.ts", "b.ts"]);
  assert.deepEqual(scopes[1], ["c.ts", "d.ts"]);
  // BOOP-68: the chunked handoff wraps the ctx too — a chunked
  // re-review must not silently lose the settled ground.
  assert.equal(chunkCtxs.length, 2);
  for (const c of chunkCtxs) {
    assert.match(
      String((c as { priorAdjudicationsBlock?: string }).priorAdjudicationsBlock || ""),
      /seeded ground/,
      "every chunk's ctx must carry the prior adjudications block",
    );
  }
  assert.equal(state.chunkCoverage.chunkCount, 2);
  assert.equal(state.chunkCoverage.chunksRun, 2);
  assert.equal(state.chunkCoverage.chunksFailed, 0);
  assert.equal(state.chunkCoverage.filesCovered, 4);
});

test("a change set that fits one chunk is not chunked (BOOP-300)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  const deps = recordingDeps({ env: { BOOP_CHUNK_MAX_FILES: "20" } });
  const state: any = { selection: chunkSelection(["a.ts", "b.ts"]) };
  let calls = 0;
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async () => {
        calls++;
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(calls, 1, "a small change set takes the single-pass path");
  assert.equal(state.chunkCoverage, undefined);
});

test("the chunking flag off leaves the dispatch untouched (BOOP-300)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: {},
  };
  const deps = recordingDeps({ env: { BOOP_CHUNK_MAX_FILES: "1" } });
  const state: any = { selection: chunkSelection(["a.ts", "b.ts", "c.ts"]) };
  let calls = 0;
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async () => {
        calls++;
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(calls, 1, "the flag off means one dispatch, whatever the size");
  assert.equal(state.chunkCoverage, undefined);
});

test("a chunk that fails is reported, not silently dropped (BOOP-300)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  const deps = recordingDeps({ env: { BOOP_CHUNK_MAX_FILES: "2" } });
  const state: any = { selection: chunkSelection(["a.ts", "b.ts", "c.ts", "d.ts"]) };
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async (_names: string[], _c: unknown, _d: unknown, shared: any) => {
        if (shared.chunkPaths[0] === "c.ts") throw new Error("chunk exploded");
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(state.chunkCoverage.chunksFailed, 1);
  assert.equal(state.chunkCoverage.chunksRun, 1);
  // F1: the files of a failed chunk and the files the chunk
  // budget never reached are different facts, and they are
  // reported apart.
  assert.deepEqual(state.chunkCoverage.failedChunkPaths, ["c.ts", "d.ts"]);
  assert.deepEqual(state.chunkCoverage.uncoveredPaths, []);
  assert.equal(state.chunkCoverage.failedChunks.length, 1);
  assert.match(state.chunkCoverage.failedChunks[0].error, /chunk exploded/);
  // The chunk that worked still contributed.
  assert.equal(state.chunkCoverage.filesCovered, 2);
  // The experts of the failed chunk are recorded as failed, so
  // the narrator takes the partial-failure path.
  assert.deepEqual((state.failedExperts || []).map((f: any) => f.name), ["correctness"]);
});

test("the chunk coverage reaches the posted review (BOOP-300)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: fakeReview(),
    chunkCoverage: {
      chunkCount: 3,
      chunksRun: 2,
      chunksFailed: 1,
      filesInScope: 40,
      filesCovered: 24,
      uncoveredPaths: ["x.ts"],
      failedChunks: [{ index: 1, error: "expert panel failed" }],
    },
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  const body = octo.calls.createComment[0]?.body as string;
  assert.match(body, /\*\*Chunk coverage:\*\*/);
  assert.match(body, /3 chunks/);
  assert.match(body, /1 failed/);
  assert.match(body, /24 of 40 changed files were covered/);
  assert.match(body, /chunk 2 failed: expert panel failed/);
});

test("a failed chunk caps the review's confidence (BOOP-300)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: { ...fakeReview(), confidence: "high" },
    chunkCoverage: {
      chunkCount: 2,
      chunksRun: 1,
      chunksFailed: 1,
      filesInScope: 10,
      filesCovered: 5,
      uncoveredPaths: [],
      failedChunks: [{ index: 1, error: "expert panel failed" }],
    },
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.equal(state.review.confidence, "medium");
});

test("the fetch stage routes the model by the diff size (BOOP-309)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    prBaseRef: "main",
    diffRange: "main...head",
    openrouterModel: "configured/model",
    featureFlags: { diff_size_routing: true },
  };
  const deps = recordingDeps({
    env: { BOOP_MODEL_ROUTING_JSON: ROUTING_BANDS },
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--numstat")) {
        return { stdout: "3\t4\tsrc/a.ts\n1\t1\tsrc/b.ts\n", stderr: "", exitCode: 0 };
      }
      if (args.includes("--unified=0")) {
        return {
          stdout: "@@ -1,0 +2,3 @@\n+x\n@@ -9,0 +12,1 @@\n+y\n@@ -20,0 +24,1 @@\n+z\n",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const state: any = {};
  await STAGES.find((s) => s.id === "fetch")!.run(ctx, deps as never, {} as never, state);
  // 2 files, 3 hunks, 9 changed lines — inside the small band.
  assert.equal(ctx.openrouterModel, "cheap/model");
  assert.equal(state.routingDecision?.band, "small");
  assert.equal(state.routingDecision?.files, 2);
  assert.equal(state.routingDecision?.hunks, 3);
  assert.equal(state.routingDecision?.changedLines, 9);
});

test("the routing choice is logged as a lens row (BOOP-309)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    prBaseRef: "main",
    diffRange: "main...head",
    openrouterModel: "configured/model",
    featureFlags: { diff_size_routing: true },
  };
  const rows: any[] = [];
  const deps = recordingDeps({
    env: { BOOP_MODEL_ROUTING_JSON: ROUTING_BANDS },
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--numstat")) {
        return { stdout: "3\t4\tsrc/a.ts\n", stderr: "", exitCode: 0 };
      }
      if (args.includes("--unified=0")) {
        return { stdout: "@@ -1,0 +2,3 @@\n+x\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  deps.decideLensTelemetry = rows;
  const state: any = {};
  await STAGES.find((s) => s.id === "fetch")!.run(ctx, deps as never, {} as never, state);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].lens, "decisions:model_routing");
  assert.equal(rows[0].model, "cheap/model");
  assert.equal(rows[0].costUsd, 0);
});

test("the routing flag off keeps the configured model (BOOP-309)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    prBaseRef: "main",
    diffRange: "main...head",
    openrouterModel: "configured/model",
    featureFlags: {},
  };
  const deps = recordingDeps({
    env: { BOOP_MODEL_ROUTING_JSON: ROUTING_BANDS },
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--numstat")) {
        return { stdout: "3\t4\tsrc/a.ts\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const state: any = {};
  await STAGES.find((s) => s.id === "fetch")!.run(ctx, deps as never, {} as never, state);
  assert.equal(ctx.openrouterModel, "configured/model");
  assert.equal(state.routingDecision, undefined);
});

test("no band table means no routing (BOOP-309)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    prBaseRef: "main",
    diffRange: "main...head",
    openrouterModel: "configured/model",
    featureFlags: { diff_size_routing: true },
  };
  const deps = recordingDeps({
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--numstat")) {
        return { stdout: "3\t4\tsrc/a.ts\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const state: any = {};
  await STAGES.find((s) => s.id === "fetch")!.run(ctx, deps as never, {} as never, state);
  assert.equal(ctx.openrouterModel, "configured/model");
  assert.equal(state.routingDecision, undefined);
});

test("each chunk gets its own dispatch snapshot (BOOP-300)", async () => {
  // The snapshot records which experts already finished so a
  // retried run resumes. With one snapshot for the whole
  // dispatch, the second chunk would find every expert "already
  // completed" and skip the review entirely.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  const deps = recordingDeps({ env: { BOOP_CHUNK_MAX_FILES: "2" } });
  deps.dispatchSnapshotPath = "/work/expert-progress.json";
  const state: any = { selection: chunkSelection(["a.ts", "b.ts", "c.ts", "d.ts"]) };
  const snapshotPaths: string[] = [];
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async (_names: string[], _c: unknown, d: any) => {
        snapshotPaths.push(d.dispatchSnapshotPath);
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(snapshotPaths.length, 2);
  assert.notEqual(snapshotPaths[0], snapshotPaths[1], "the chunks must not share a snapshot");
  // The documented shape: the base path plus the chunk index.
  assert.equal(snapshotPaths[0], "/work/expert-progress.json.chunk-0");
  assert.equal(snapshotPaths[1], "/work/expert-progress.json.chunk-1");
});

test("every chunk failing reads as a failed review, not a clean one (BOOP-300)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  const deps = recordingDeps({ env: { BOOP_CHUNK_MAX_FILES: "2" } });
  const state: any = { selection: chunkSelection(["a.ts", "b.ts", "c.ts", "d.ts"]) };
  // A panel of more than one expert: the failure records every
  // expert of the chunk, not just the first.
  const panel = ["correctness", "api-design", "readability"];
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => panel,
      runExperts: async () => {
        throw new Error("the model call failed");
      },
    } as never,
    state,
  );
  assert.equal(state.chunkCoverage?.chunksRun, 0);
  assert.equal(state.chunkCoverage?.chunksFailed, 2);
  assert.equal(state.chunkCoverage?.failedChunks?.length, 2);
  // The experts are recorded as failed, so the narrator takes the
  // partial-failure path instead of the clean "no findings means
  // approval" one.
  assert.deepEqual((state.failedExperts || []).map((f: any) => f.name), panel);

  // And the posted review does not read as a clean approval: the
  // summary stage drops the confidence to "low" when no chunk ran.
  const octo = fakeOctokit();
  const summaryState = { ...state, octokit: octo, review: { ...fakeReview(), confidence: "high" } };
  await STAGES.find((s) => s.id === "summary")!.run(
    { ...fakeCtx },
    recordingDeps() as never,
    {} as never,
    summaryState,
  );
  assert.equal(summaryState.review.confidence, "low");
});

test("a review where no chunk ran does not claim high confidence (BOOP-300)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: { ...fakeReview(), confidence: "high" },
    chunkCoverage: {
      chunkCount: 2,
      chunksRun: 0,
      chunksFailed: 2,
      filesInScope: 10,
      filesCovered: 0,
      uncoveredPaths: [],
      failedChunkPaths: ["a.ts", "b.ts", "c.ts", "d.ts"],
      unreachedChunks: [],
      failedChunks: [
        { index: 0, error: "the model call failed" },
        { index: 1, error: "the model call failed" },
      ],
    },
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.equal(state.review.confidence, "low");
});

// --- BOOP-300 review round 2: the budget and the id namespace -------

test("the chunk time budget does not skip the first chunk (BOOP-300)", async () => {
  // The budget is measured against the *observed* cost of the
  // chunks that ran, not the per-expert timeout. A budget
  // measured against the timeout (15 minutes per expert) would
  // skip every chunk before the first one started, and an
  // enabled chunked review would return zero findings.
  //
  // The panel is three experts on purpose: a one-expert panel
  // fits inside the 20-minute default budget even under the
  // timeout projection, so the test would pass with the
  // regression.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  const deps = recordingDeps({ env: { BOOP_CHUNK_MAX_FILES: "2" } });
  const state: any = { selection: chunkSelection(["a.ts", "b.ts", "c.ts", "d.ts"]) };
  let calls = 0;
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness", "api-design", "readability"],
      runExperts: async () => {
        calls++;
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(calls, 2, "both chunks run under the default budget");
  assert.equal(state.chunkCoverage?.chunksRun, 2);
});

test("the time budget stops the dispatch and reports the rest (BOOP-300)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  // A budget of one millisecond: the first chunk runs, and the
  // second does not fit.
  const deps = recordingDeps({ env: { BOOP_CHUNK_MAX_FILES: "2", BOOP_CHUNK_TIME_BUDGET_MS: "1" } });
  const state: any = { selection: chunkSelection(["a.ts", "b.ts", "c.ts", "d.ts"]) };
  let calls = 0;
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async () => {
        calls++;
        // Burn a millisecond so the projection exceeds the budget.
        await new Promise((r) => setTimeout(r, 5));
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(calls, 1, "the second chunk does not fit in the budget");
  assert.equal(state.chunkCoverage?.chunksRun, 1);
  assert.equal(state.chunkCoverage?.unreachedChunks?.length, 1);
  assert.deepEqual(state.chunkCoverage?.unreachedChunks?.[0]?.paths, ["c.ts", "d.ts"]);
});

test("two chunks with the same finding id keep both findings (BOOP-300)", async () => {
  // The expert parser mints a synthetic id per response, so two
  // chunks produce the same id. The merge must not collapse them.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  const deps = recordingDeps({ env: { BOOP_CHUNK_MAX_FILES: "2" } });
  const state: any = { selection: chunkSelection(["a.ts", "b.ts", "c.ts", "d.ts"]) };
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async () => ({
        findings: [
          {
            id: "correctness-0",
            expert: "correctness",
            severity: "follow-up",
            title: "a finding",
            body: "body",
            path: "a.ts",
            line: 3,
          },
        ],
        lensTelemetry: [],
        failed: [],
      }),
    } as never,
    state,
  );
  assert.equal(state.findings.length, 2, "both chunks' findings survive the merge");
  const ids = state.findings.map((f: any) => f.id).sort(compareCodeUnit);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2, "the two findings must not share an id");
  assert.ok(ids[0].startsWith("0:"), `the first chunk's finding carries its chunk: ${ids[0]}`);
  assert.ok(ids[1].startsWith("1:"), `the second chunk's finding carries its chunk: ${ids[1]}`);
});

test("a change set that should have been chunked says so (BOOP-300)", async () => {
  // The selector soft-failed, so there was nothing to pack, and the
  // change set was too big for one pass. A review that did not
  // chunk must not read like one that did.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  const deps = recordingDeps();
  const state: any = {
    runStatsDraft: { diffFiles: 200, diffInsertions: 9000, diffDeletions: 100 },
    selectionDegradedReason: "git could not diff any candidate range",
  };
  let calls = 0;
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async () => {
        calls++;
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(state.chunkCoverage?.skipped !== undefined, true);
  // The skip record is written, and the panel still ran: an early
  // return after the record would pass every other test.
  assert.equal(calls, 1, "the panel runs even when the skip record was written");
  const block = renderChunkCoverage(state.chunkCoverage!);
  assert.match(block, /not chunked/);
  assert.match(block, /file selection did not run/);
  // The measured branch and the unmeasured one say different
  // things, and a test that cannot tell them apart proves
  // nothing.
  assert.match(block, /too large for one review pass/);
  assert.equal(state.chunkCoverage.skipped.filesInScope, 200);

  // The statement has to reach the summary, not just the state:
  // the reader of the PR comment is the one it is for.
  const octo = fakeOctokit();
  const summaryState = { ...state, octokit: octo, review: { ...fakeReview() } };
  await STAGES.find((s) => s.id === "summary")!.run(
    { ...fakeCtx },
    recordingDeps() as never,
    {} as never,
    summaryState,
  );
  const body = octo.calls.createComment[0]?.body as string;
  assert.match(body, /\*\*Chunk coverage:\*\*/);
  assert.match(body, /not chunked/);
});

test("an unmeasured change set that skipped the chunking says so (BOOP-300)", async () => {
  // An unmeasured size is not a small one: the runner cannot claim
  // the change set was small when it does not know how big it was.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  const deps = recordingDeps();
  const state: any = { selectionDegradedReason: "git could not diff any candidate range" };
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
    } as never,
    state,
  );
  assert.equal(state.chunkCoverage?.skipped !== undefined, true);
  const block = renderChunkCoverage(state.chunkCoverage!);
  assert.match(block, /never measured/);
  // Zero would read as "the change set was empty", which is a
  // different fact.
  assert.equal(state.chunkCoverage.skipped.filesInScope, null);
});

test("a small change set that skipped the chunking says nothing (BOOP-300)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { chunking: true },
  };
  const deps = recordingDeps();
  const state: any = {
    runStatsDraft: { diffFiles: 2, diffInsertions: 30, diffDeletions: 10 },
    selectionDegradedReason: "git could not diff any candidate range",
  };
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness"],
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
    } as never,
    state,
  );
  // A small change set that fit one pass needs no chunk coverage
  // block: nothing was skipped.
  assert.equal(state.chunkCoverage, undefined);
});

// --- BOOP-309 review round 1: the routing's edges -------------------

test("a failed hunk count routes nothing (BOOP-309)", async () => {
  // Zero hunks would satisfy every band's hunk limit, so a failed
  // count must not read as "no hunks": the run keeps the model it
  // was configured with.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    prBaseRef: "main",
    diffRange: "main...head",
    openrouterModel: "configured/model",
    featureFlags: { diff_size_routing: true },
  };
  const deps = recordingDeps({
    env: { BOOP_MODEL_ROUTING_JSON: ROUTING_BANDS },
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--numstat")) {
        return { stdout: "30\t40\tsrc/a.ts\n", stderr: "", exitCode: 0 };
      }
      if (args.includes("--unified=0")) {
        // The hunk count failed.
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const state: any = {};
  await STAGES.find((s) => s.id === "fetch")!.run(ctx, deps as never, {} as never, state);
  assert.equal(ctx.openrouterModel, "configured/model");
  assert.equal(state.routingDecision, undefined);
});

test("a pinned per-stage model wins over the routed model (BOOP-309)", async () => {
  // The routed model is the fallback; an explicit per-stage pin is
  // a decision and still wins.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    prBaseRef: "main",
    diffRange: "main...head",
    openrouterModel: "configured/model",
    featureFlags: { diff_size_routing: true },
    agentSettings: {
      walkthrough: { model: "pinned/walkthrough", temperature: null },
      narrator: { model: null, temperature: null },
      ste_polisher: { model: null, temperature: null },
      experts: {},
    },
  };
  const deps = recordingDeps({
    env: { BOOP_MODEL_ROUTING_JSON: ROUTING_BANDS },
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--numstat")) {
        return { stdout: "30\t40\tsrc/a.ts\n", stderr: "", exitCode: 0 };
      }
      if (args.includes("--unified=0")) {
        return { stdout: "@@ -1,0 +2,1 @@\n+x\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const state: any = {};
  await STAGES.find((s) => s.id === "fetch")!.run(ctx, deps as never, {} as never, state);
  // The run's default model moved...
  assert.equal(ctx.openrouterModel, "strong/model");
  // ...but the walkthrough still uses the pinned one.
  assert.equal(
    pickModel(ctx.agentSettings, "walkthrough", ctx),
    "pinned/walkthrough",
    "an explicit per-stage model wins over the routed model",
  );
});

test("a change set that was not chunked does not claim high confidence (BOOP-300)", async () => {
  const octo = fakeOctokit();
  const deps = recordingDeps();
  const ctx: any = { ...fakeCtx };
  const state: any = {
    passed: [],
    sub: {},
    octokit: octo,
    review: { ...fakeReview(), confidence: "high" },
    chunkCoverage: {
      skipped: {
        reason: "the change set was too large for one review pass, and the file selection did not run",
        filesInScope: 200,
      },
    },
  };
  const stage = STAGES.find((s) => s.id === "summary")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.equal(state.review.confidence, "medium");
});

test("a band that names the configured model routes nowhere (BOOP-309)", async () => {
  // The band picked the model the run already uses: there is no
  // routing to report, so the run carries no routing decision.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    prBaseRef: "main",
    diffRange: "main...head",
    openrouterModel: "cheap/model",
    featureFlags: { diff_size_routing: true },
  };
  const deps = recordingDeps({
    env: { BOOP_MODEL_ROUTING_JSON: ROUTING_BANDS },
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--numstat")) {
        return { stdout: "1\t1\tsrc/a.ts\n", stderr: "", exitCode: 0 };
      }
      if (args.includes("--unified=0")) {
        return { stdout: "@@ -1,0 +2,1 @@\n+x\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const state: any = {};
  const rows: any[] = [];
  deps.decideLensTelemetry = rows;
  await STAGES.find((s) => s.id === "fetch")!.run(ctx, deps as never, {} as never, state);
  assert.equal(ctx.openrouterModel, "cheap/model");
  assert.equal(state.routingDecision, undefined);
  // No routing, no row: the row is the record of a choice, and
  // there was no choice to record.
  assert.deepEqual(rows, []);
});
