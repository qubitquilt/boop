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
import { recordingDeps, fakeOctokit, fakeCtx, fakeReview, scopeOf, rulesDeps, toolName, promptAdvertises, tokenadeIndexDeps, GIT_SYMBOLS, runStructuralContext, productionRunnerCtx, LEARNINGS_DOC, runLearnings, runReflectionStage, runMinedRulesMinerStage } from "./workflow_test_helpers.ts";


// --- the checkpoint gate and the scope (BOOP-358) -------------------------

test("the checkpoint does not read the scope's answer as a caller pin", async () => {
  // `ctx.diffRange` is the CALLER's pin. The scope's answer lives in
  // `ctx.scope`, so a gate that re-runs after the scope resolved
  // still gets to decide whether the review narrows to the delta. A
  // single field per coordinate: the gate reads the pin, the scope
  // writes the scope, and neither can be mistaken for the other.
  //
  // The scope sub-stage runs FIRST here — it is the writer this test
  // protects, and a hand-built scope fixture would not notice a
  // regression that wrote the scope's answer into `ctx.diffRange`.
  const deps = recordingDeps({
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--name-only")) {
        return { stdout: "src/app.ts\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const previous = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const withScope: any = {
    ...fakeCtx,
    reviewNumber: 2,
    previousHeadSha: previous,
  };
  const scopeStage = REVIEW_SUB_STAGES.find((s) => s.id === "scope")!;
  await scopeStage.run(withScope, deps as never, {} as never, {} as never);
  assert.ok(withScope.scope, "the scope sub-stage must resolve the scope");
  assert.equal(
    withScope.diffRange,
    undefined,
    "the scope must not write the caller's pin: the gate reads that field",
  );
  await checkpointSubStage(withScope, deps as never, {} as never, {} as never);
  assert.notEqual(
    withScope.checkpointAllowsNarrowing,
    undefined,
    "a resolved scope must not look like a caller pin: the gate decides",
  );

  // A real pin still wins the gate outright: the gate decides between
  // previousHead and base, not against an explicit pin.
  const withPin: any = {
    ...fakeCtx,
    reviewNumber: 2,
    previousHeadSha: previous,
    diffRange: "pinned..range",
  };
  await checkpointSubStage(withPin, deps as never, {} as never, {} as never);
  assert.equal(
    withPin.checkpointAllowsNarrowing,
    undefined,
    "a caller pin wins the gate outright",
  );
});

test("the code-graph stage reads the scope's file set, not a range of its own (BOOP-358)", async () => {
  // A pod that resumes past the scope sub-stage has no scope of its
  // own, and the stage resolves the SAME scope every other consumer
  // reads. Deriving a range here would put the graph and the
  // co-change mining over `base...head` while the review reads the
  // delta — the exact disagreement this PR closes.
  //
  // No ctx.scope is planted: memoizing it here would skip the
  // resolver and leave the no-scope resume path — the one this test
  // names — untested.
  const calls: string[][] = [];
  const deps = tokenadeIndexDeps({ symbols: {}, changed: "src/from-git.ts\n" });
  const inner = deps.execFile;
  deps.execFile = (async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    return inner(cmd, args);
  }) as typeof deps.execFile;
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    featureFlags: { code_graph: true },
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph")!;
  await stage.run(ctx, deps as never, {} as never, {});
  // The stage's own fallback: a pod with no scope resolves one, and
  // that answer is the only file set it works about.
  assert.ok(ctx.scope, "a scope-less pod must resolve the run's scope");
  assert.deepEqual(ctx.scope.changedFiles, ["src/from-git.ts"]);
  const affected = calls.find((c) => c[0] === "tokenade" && c.includes("impact"));
  assert.ok(affected, "the affected-test query must run");
  assert.ok(
    affected.includes("src/from-git.ts"),
    "the query must carry the resolved scope's files",
  );
  // One diff name-only read, by the scope resolver: a stage that
  // derived a range of its own would read the file list a second
  // time. (The co-change miner reads history with `git log
  // --name-only`; that is not a second diff read.)
  const listReads = calls.filter(
    (c) => c.includes("diff") && c.includes("--name-only"),
  );
  assert.equal(listReads.length, 1, "the file list is read once, by the scope");
});

test("the risk-areas stage reads the scope's range, not a range of its own (BOOP-358)", async () => {
  // The same shape as the code-graph stage: a stage that derived a
  // range would look at a different diff than the review.
  const calls: string[][] = [];
  const deps = recordingDeps({
    execFile: async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (args.includes("--unified=0")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([
        { path: "src/a.ts", line_start: 1, line_end: 5, tenant_id: "t", owner: "o", repo: "r" },
      ]),
      json: async () => [],
    }),
  });
  const delta = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  // A pod that resumes past the scope sub-stage: no scope of its own.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    featureFlags: { risk_areas: true },
    dashboardUrl: "https://dashboard.example",
    dashboardToken: "token",
    reviewNumber: 2,
    previousHeadSha: delta,
    checkpointAllowsNarrowing: true,
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "risk-areas")!;
  await stage.run(ctx, deps as never, {} as never, {});
  // The stage works about the RUN's scope: it resolves the same scope
  // every other consumer reads, rather than deriving a range of its
  // own and working about a different diff than the review.
  assert.equal(ctx.scope?.range, `${delta}...${fakeCtx.prHeadSha}`);
  const diff = calls.find((c) => c.includes("--unified=0"));
  assert.ok(diff, "the changed-line read must run");
  assert.ok(
    diff.includes(`${delta}...${fakeCtx.prHeadSha}`),
    `the read must carry the scope's range: ${diff.join(" ")}`,
  );
  // The scope's list is the only one: the resolver reads it once, and
  // a stage that derived a range of its own would read it again.
  const listReads = calls.filter((c) => c.includes("--name-only"));
  assert.equal(listReads.length, 1, "the file list is read once, by the scope");
});

test("the risk-areas stage resolves the repo directory through the shared lookup", async () => {
  // Re-review #2 (O2 → F3): the stage read deps.paths?.repoDir
  // directly, so a hand-built context carrying only ctx.repoDir
  // silently produced no overlap. Routing it through repoDirFor
  // makes the fallback real; this test is what catches the revert —
  // with only ctx.repoDir set, the changed-line read must still run.
  const calls: string[][] = [];
  let diffCwd: string | undefined;
  const deps = recordingDeps({
    execFile: async (cmd: string, args: string[], opts?: { cwd?: string }) => {
      calls.push([cmd, ...args]);
      if (args.includes("--unified=0")) diffCwd = opts?.cwd;
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([
        { path: "src/a.ts", line_start: 1, line_end: 5, tenant_id: "t", owner: "o", repo: "r" },
      ]),
      json: async () => [],
    }),
  });
  delete (deps as { paths?: unknown }).paths;
  const ctx: any = {
    ...fakeCtx,
    paths: undefined,
    repoDir: "/from/ctx",
    featureFlags: { risk_areas: true },
    dashboardUrl: "https://dashboard.example",
    dashboardToken: "token",
    reviewNumber: 2,
    previousHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    checkpointAllowsNarrowing: true,
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "risk-areas")!;
  await stage.run(ctx, deps as never, {} as never, {});
  const diff = calls.find((c) => c.includes("--unified=0"));
  assert.ok(diff, "the changed-line read must run through the ctx.repoDir fallback");
  // Re-review #4 (F4): the read running is not enough — it must run
  // IN the resolved directory. The read carried a different cwd would
  // diff the wrong tree while the test stayed green. The argv keeps
  // the sibling tests' recording shape; the cwd rides its own
  // variable (re-review #5, O1).
  assert.equal(diffCwd, "/from/ctx");
});

test("the scope sub-stage re-measures the diff shape over the scope's range (BOOP-358)", async () => {
  // The fetch stage measures the PR's full range, before the
  // checkpoint gate can narrow a re-review to the delta. When the
  // scope names a different range, the numbers describe a diff the
  // review did not read, so the shape is measured again over the
  // scope's range. The chunk budget and the run-stats artifact then
  // describe the review's own coverage.
  const sha = fakeCtx.prHeadSha;
  const prev = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const numstatCalls: string[] = [];
  const deps = recordingDeps({
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--numstat")) {
        numstatCalls.push(args[args.length - 1] ?? "");
        return { stdout: "1\t0\tsrc/app.ts\n", stderr: "", exitCode: 0 };
      }
      if (args.includes("--name-only")) {
        return { stdout: "src/app.ts\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "scope")!;

  // A narrowed re-review: the scope is the delta, the fetch stage
  // measured the whole PR.
  const narrowed: any = {
    ...fakeCtx,
    reviewNumber: 2,
    previousHeadSha: prev,
    checkpointAllowsNarrowing: true,
  };
  const narrowedState: any = {
    runStatsDraft: {
      diffFiles: 900,
      diffInsertions: 8000,
      diffDeletions: 200,
      measuredRange: `main...${sha}`,
    },
  };
  await stage.run(narrowed, deps as never, {} as never, narrowedState);
  assert.equal(narrowedState.runStatsDraft.diffFiles, 1, "the shape describes the scope's range");
  assert.equal(narrowedState.runStatsDraft.measuredRange, `${prev}...${sha}`);
  // The measurement ran over the SCOPE's range, not over the range the
  // draft was labelled with: a re-measure that passed the label would
  // measure the wrong diff and the numbers would look right.
  assert.equal(
    numstatCalls.at(-1),
    `${prev}...${sha}`,
    "the measurement must run over the scope's range",
  );

  // A first review: the scope IS the range the fetch stage measured,
  // so the numbers stand and no second measurement is taken.
  const first: any = { ...fakeCtx };
  const firstState: any = {
    runStatsDraft: {
      diffFiles: 900,
      diffInsertions: 8000,
      diffDeletions: 200,
      measuredRange: `main...${sha}`,
    },
  };
  const before = numstatCalls.length;
  await stage.run(first, deps as never, {} as never, firstState);
  assert.equal(firstState.runStatsDraft.diffFiles, 900, "the fetch stage's numbers stand");
  assert.equal(
    numstatCalls.length,
    before,
    "no second measurement when the scope names the range already measured",
  );
});

test("an empty delta is measured, and the numbers say so (BOOP-358)", async () => {
  // A re-review of an unchanged head gives an empty delta. The
  // measurement succeeded and found nothing, which is a fact: the
  // chunk budget must budget for the delta the review reads, not for
  // the whole PR the fetch stage measured.
  const sha = fakeCtx.prHeadSha;
  const prev = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const deps = recordingDeps({
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--numstat")) return { stdout: "", stderr: "", exitCode: 0 };
      if (args.includes("--name-only")) return { stdout: "", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "scope")!;
  const ctx: any = {
    ...fakeCtx,
    reviewNumber: 2,
    previousHeadSha: prev,
    checkpointAllowsNarrowing: true,
  };
  const state: any = {
    runStatsDraft: {
      diffFiles: 900,
      diffInsertions: 8000,
      diffDeletions: 200,
      measuredRange: `main...${sha}`,
    },
  };
  await stage.run(ctx, deps as never, {} as never, state);
  assert.equal(state.runStatsDraft.diffFiles, 0, "an empty delta measures zero files");
  assert.equal(state.runStatsDraft.diffInsertions, 0);
  assert.equal(state.runStatsDraft.measuredRange, `${prev}...${sha}`);
});

test("a failed measurement leaves the previous numbers and their range (BOOP-358)", async () => {
  // The numstat read failed. The previous numbers stand, and with them
  // the range they describe: labelling them with the scope's range
  // would claim a measurement that never happened.
  const sha = fakeCtx.prHeadSha;
  const prev = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const deps = recordingDeps({
    execFile: async (_bin: string, args: string[]) => {
      if (args.includes("--numstat")) throw new Error("git: numstat failed");
      if (args.includes("--name-only")) return { stdout: "src/app.ts\n", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "scope")!;
  const ctx: any = {
    ...fakeCtx,
    reviewNumber: 2,
    previousHeadSha: prev,
    checkpointAllowsNarrowing: true,
  };
  const state: any = {
    runStatsDraft: {
      diffFiles: 900,
      diffInsertions: 8000,
      diffDeletions: 200,
      measuredRange: `main...${sha}`,
    },
  };
  await stage.run(ctx, deps as never, {} as never, state);
  assert.equal(state.runStatsDraft.diffFiles, 900, "the previous numbers stand");
  assert.equal(
    state.runStatsDraft.measuredRange,
    `main...${sha}`,
    "the range the numbers describe does not change",
  );
});

test("select sub-stage records decisions and renders the scope block (BOOP-297)", async () => {
  const sha = fakeCtx.prHeadSha;
  const numstat = `git -c core.quotePath=false diff --no-renames --numstat main...${sha}`;
  const nameStatus = `git -c core.quotePath=false diff --no-renames --name-status main...${sha}`;
  const execFile = async (cmd: string, args: string[]) => {
    const key = `${cmd} ${args.join(" ")}`;
    if (key === numstat) {
      return { stdout: "2\t0\tsrc/app.ts\n-\t-\tlogo.png\n", stderr: "", exitCode: 0 };
    }
    if (key === nameStatus) {
      return { stdout: "M\tsrc/app.ts\nM\tlogo.png\n", stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "not mocked", exitCode: 128 };
  };
  const deps = recordingDeps({
    execFile,
    fs: {
      readFile: async () => {
        const e = new Error("ENOENT") as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      },
    },
  });
  const ctx: any = {
    ...fakeCtx,
    scope: scopeOf(`main...${sha}`, ["src/app.ts", "logo.png"]),
  };
  const state: any = { passed: [], sub: {} };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "select")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.deepEqual(state.selection.reviewedPaths, ["src/app.ts"]);
  assert.deepEqual(
    state.selection.excludedDecisions.map((d: { path: string }) => d.path),
    ["logo.png"],
  );
  assert.equal(state.selectionDegradedReason, undefined);
  assert.match(ctx.reviewScopeBlock, /## Review scope/);
  assert.match(ctx.reviewScopeBlock, /- src\/app\.ts/);
  // BOOP-308: the select → tools handoff. The tools read the same
  // tracker the narrate stage reads; a second object would make the
  // nudge unable to see any read.
  assert.ok(state.readCoverage);
  assert.equal(deps.readCoverage, state.readCoverage);
});

test("select sub-stage is fail-soft when the scope cannot be resolved (BOOP-358)", async () => {
  // A pod that resumes past the scope sub-stage resolves the scope
  // here, through the same memoized resolver. When even that fails,
  // the whole diff is in scope — the pre-BOOP-358 behaviour — and
  // the summary says so.
  const deps = recordingDeps({
    execFile: async () => ({ stdout: "", stderr: "boom", exitCode: 128 }),
  });
  const ctx: any = { ...fakeCtx };
  const state: any = { passed: [], sub: {} };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "select")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.equal(state.selection, undefined);
  assert.equal(ctx.reviewScopeBlock, undefined);
  // A degraded run must be visible. The reason lands on
  // state so the summary stage can append the degraded coverage note.
  assert.match(state.selectionDegradedReason, /the review scope could not be resolved/);
});

test("select sub-stage reviews the scope's files when the metadata read fails (BOOP-358)", async () => {
  // The file set is the scope's. When the diff metadata cannot be
  // read, the sizes and the statuses are unknown — and an unknown
  // size is not a large file, an unknown status is not a deleted
  // one. Doubt reviews MORE, never less.
  const sha = fakeCtx.prHeadSha;
  const deps = recordingDeps({
    execFile: async () => ({ stdout: "", stderr: "boom", exitCode: 128 }),
    fs: {
      readFile: async () => {
        const e = new Error("ENOENT") as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      },
    },
  });
  const ctx: any = {
    ...fakeCtx,
    scope: scopeOf(`main...${sha}`, ["src/app.ts"]),
  };
  const state: any = { passed: [], sub: {} };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "select")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.deepEqual(state.selection.reviewedPaths, ["src/app.ts"]);
  // Unknown is not zero: the decision reaches the chunk planner with
  // no size, which is what keeps an unmeasured file out of a packed
  // chunk. A restored `added: 0` mapping would make this a number.
  assert.equal(state.selection.decisions[0].changedLines, undefined);
  assert.equal(state.selectionDegradedReason, undefined);
});

test("select sub-stage reports the scope's range (BOOP-358)", async () => {
  // The re-review range is the scope's business (the checkpoint gate
  // decides it, the resolver reads it). The selection carries the
  // range it was computed over so the preview and the summary can
  // name it.
  const head = fakeCtx.prHeadSha;
  const prev = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const numstat = `git -c core.quotePath=false diff --no-renames --numstat ${prev}...${head}`;
  const nameStatus = `git -c core.quotePath=false diff --no-renames --name-status ${prev}...${head}`;
  const execFile = async (cmd: string, args: string[]) => {
    const key = `${cmd} ${args.join(" ")}`;
    if (key === numstat) return { stdout: "1\t0\tsrc/app.ts\n", stderr: "", exitCode: 0 };
    if (key === nameStatus) return { stdout: "M\tsrc/app.ts\n", stderr: "", exitCode: 0 };
    return { stdout: "", stderr: "not mocked", exitCode: 128 };
  };
  const deps = recordingDeps({
    execFile,
    fs: {
      readFile: async () => {
        const e = new Error("ENOENT") as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      },
    },
  });
  const ctx: any = {
    ...fakeCtx,
    scope: scopeOf(`${prev}...${head}`, ["src/app.ts"]),
  };
  const state: any = { passed: [], sub: {} };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "select")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.deepEqual(state.selection.reviewedPaths, ["src/app.ts"]);
  assert.equal(state.selection.range, `${prev}...${head}`);
  assert.equal(state.selectionDegradedReason, undefined);
});

test("select sub-stage treats a healthy empty diff as a skip, not a degradation", async () => {
  const sha = fakeCtx.prHeadSha;
  const execFile = async (cmd: string, args: string[]) => {
    const key = `${cmd} ${args.join(" ")}`;
    if (key.includes("--numstat") || key.includes("--name-status")) {
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "not mocked", exitCode: 128 };
  };
  const deps = recordingDeps({
    execFile,
    fs: {
      readFile: async () => {
        const e = new Error("ENOENT") as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      },
    },
  });
  const ctx: any = {
    ...fakeCtx,
    scope: scopeOf(`main...${sha}`, []),
  };
  const state: any = { passed: [], sub: {} };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "select")!;
  await stage.run(ctx, deps as never, {} as never, state);
  assert.equal(state.selection, undefined);
  assert.equal(state.selectionDegradedReason, undefined);
  assert.equal(ctx.reviewScopeBlock, undefined);
});
