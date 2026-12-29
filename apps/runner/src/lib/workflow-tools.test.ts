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
import { AFFECTED_FILES_CAP } from "./tokenade_affected_tests.ts";
import { buildAgentTools } from "./tools.ts";
import { selectRuleBindings } from "./rules/rules.ts";
import type { Ctx } from "../types.ts";
import { recordingDeps, fakeOctokit, fakeCtx, fakeReview, scopeOf, rulesDeps, toolName, promptAdvertises, tokenadeIndexDeps, GIT_SYMBOLS, runStructuralContext, productionRunnerCtx, LEARNINGS_DOC, runLearnings, runReflectionStage, runMinedRulesMinerStage } from "./workflow_test_helpers.ts";
import { compareCodeUnit } from "./strings.ts";

// Answers `tokenade index --json` the way the CLI does: stored when the
// index should be present, a failed build otherwise. Everything else is
// a silent success, as the fetch stage's other calls expect.
function indexStub(present: boolean) {
  return async (cmd: string, args: string[]) => {
    if (cmd === "tokenade" && args[0] === "index") {
      return present
        ? { stdout: JSON.stringify({ stored: true, files_indexed: 3, symbols: 9 }), exitCode: 0 }
        : { stdout: "", exitCode: 1 };
    }
    return { stdout: "", exitCode: 0 };
  };
}


test("the fetch stage pins one flag source that the tool registry and prompt agree on", async () => {
  // The last review comment: `deps.featureFlags` is set in exactly
  // one place (the fetch stage), but the tool registry reads
  // `ctx.featureFlags` for `git_log` while the prompt builder reads
  // `deps.featureFlags`. Same object today, so nothing is broken —
  // but the agreement is convention, not structure.
  //
  // This drives the REAL fetch stage and then asserts the
  // consequence that matters: the tool list the registry builds and
  // the tool list the prompt advertises are the same set. That is
  // the drift a reader has to catch manually otherwise.
  const deps = recordingDeps();
  deps.fs = { readFile: async () => "fake", stat: async () => ({ size: 4096, mtimeMs: 0 }) };
  deps.execFile = indexStub(true);
  deps.setupManifestLoader = undefined;
  const fetchStage = STAGES.find((s) => s.id === "fetch");

  // Flag on + index present.
  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...abc",
    featureFlags: { code_graph: true, code_history: true },
  };
  await fetchStage.run(ctx, deps, {}, { passed: [], sub: {}, installationToken: "ghs_x" });

  // The single source is populated...
  assert.deepEqual(deps.featureFlags, { code_graph: true, code_history: true });
  assert.equal(deps.tokenadeIndexAvailable, true);

  // ...and the registered tool set matches what the prompt claims.
  const registered = buildAgentTools(ctx, deps).map(toolName).sort(compareCodeUnit);
  assert.deepEqual(registered, ["code_search", "git_diff", "git_log", "read_file", "run_command"]);
  assert.ok(await promptAdvertises("code_search", deps), "prompt must advertise code_search");
  assert.ok(await promptAdvertises("git_log", deps), "prompt must advertise git_log");

  // Flag off -> neither is registered, and the prompt says neither.
  const offDeps = { ...deps, featureFlags: { code_graph: false }, tokenadeIndexAvailable: false };
  const offCtx = { ...ctx, featureFlags: { code_graph: false } };
  const offRegistered = buildAgentTools(offCtx, offDeps).map(toolName).sort(compareCodeUnit);
  assert.deepEqual(offRegistered, ["git_diff", "read_file", "run_command"]);
  assert.equal(await promptAdvertises("git_log", offDeps), false);
  assert.equal(await promptAdvertises("code_search", offDeps), false);
});

test("checklistUpdatesForStage: the graph stage owns no row of its own", async () => {
  // The code-graph stage is an enrichment pass inside "Read the
  // diff and context"; it does not check a row off (the walkthrough
  // stage completes that row). A briefing must stay invisible here
  // rather than posting a "graph: 0 symbols" line to the author.
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph");
  assert.equal(stage?.id, "code-graph");
  assert.deepEqual(checklistUpdatesForStage(fakeCtx, {}, "code-graph"), {});
  const withBriefing = {
    tokenadeIndexBriefing: { text: "<code-graph/>", symbolCount: 3, unresolved: 1 },
  };
  assert.deepEqual(checklistUpdatesForStage(fakeCtx, withBriefing, "code-graph"), {});
});

test("affectedTests is computed even when the briefing cannot resolve (F1)", async () => {
  // The two features are independent. A PR touching only a barrel
  // file or a manifest has no resolvable SYMBOL but a perfectly
  // good affected-test answer; putting the affected call below the
  // briefing's early return silently dropped it.
  const deps = tokenadeIndexDeps({
    changed: "src/index.ts\n",
    // No `query:*` entries -> the briefing has nothing to resolve.
    symbols: { "impact:src/index.ts": { dependents: ["src/index.test.ts"] } },
  });
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph");
  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...abc",
    featureFlags: { code_graph: true },
  };
  const state = {};
  await stage.run(ctx, deps, {}, state);

  // No briefing...
  assert.equal(state.tokenadeIndexBriefing, undefined);
  assert.equal(ctx.tokenadeIndexBlock, undefined);
  // ...but the affected tests are still there.
  assert.deepEqual(state.affectedTests, ["src/index.test.ts"]);
});

test("the code-graph stage populates affectedTests from the diff (BOOP-110)", async () => {
  const symbols = {
    ...GIT_SYMBOLS,
    "impact:src/lib/git.ts": {
      dependents: ["src/lib/git.test.ts", "src/lib/workflow.test.ts", "src/lib/workflow.ts"],
    },
  };
  const deps = tokenadeIndexDeps({ symbols });
  const calls = [];
  const inner = deps.execFile;
  deps.execFile = async (cmd, args, opts) => {
    calls.push({ cmd, args });
    return inner(cmd, args, opts);
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph");
  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...abc",
    featureFlags: { code_graph: true },
  };
  const state = {};
  await stage.run(ctx, deps, {}, state);
  // Only the dependents that look like tests survive.
  assert.deepEqual(state.affectedTests, ["src/lib/git.test.ts", "src/lib/workflow.test.ts"]);

  // The changed file goes in as argv, with --json. Node's execFile has
  // no `input` option, so a stdin form would read EOF.
  const impactCall = calls.find((c) => c.cmd === "tokenade" && c.args[0] === "impact");
  assert.ok(impactCall, "expected an impact call");
  assert.ok(impactCall.args.includes("src/lib/git.ts"), "the changed file must be passed as an arg");
  assert.ok(impactCall.args.includes("--json"));
});

test("no index means no tokenade subprocesses at all (F2)", async () => {
  // The stage never builds an index and never queries one that the
  // fetch stage did not build. A repo without an index must not pay
  // for failing queries before the briefing rejects the run.
  const deps = tokenadeIndexDeps({ present: false });
  const calls = [];
  const inner = deps.execFile;
  deps.execFile = async (cmd, args, opts) => {
    calls.push({ cmd, args });
    return inner(cmd, args, opts);
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph");
  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...abc",
    featureFlags: { code_graph: true },
  };
  const state = {};
  await stage.run(ctx, deps, {}, state);

  const tokenadeCalls = calls.filter((c) => c.cmd === "tokenade");
  assert.equal(tokenadeCalls.length, 0, `expected zero tokenade calls, got ${JSON.stringify(tokenadeCalls)}`);
  assert.equal(state.affectedTests, undefined);
  assert.equal(state.tokenadeIndexBriefing, undefined);
});

test("the code-graph sub-stage never builds the index; the fetch stage does (O1)", async () => {
  // The build happens once per run, before setup steps can write into
  // the tree. The sub-stage only reads what was built.
  const deps = tokenadeIndexDeps({ symbols: GIT_SYMBOLS });
  const calls = [];
  const inner = deps.execFile;
  deps.execFile = async (cmd, args, opts) => {
    calls.push({ cmd, args });
    return inner(cmd, args, opts);
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph");
  await stage.run(
    {
      ...fakeCtx,
      paths: { repoDir: "/work/repo" },
      diffRange: "main...abc",
      featureFlags: { code_graph: true },
    },
    deps,
    {},
    {},
  );
  assert.equal(
    calls.filter((c) => c.cmd === "tokenade" && c.args[0] === "index").length,
    0,
    "the sub-stage must not build the index",
  );
});

test("the graph block survives dispatch into the expert prompts (O1)", async () => {
  // The chain test pins both ends — the stage writes
  // ctx.tokenadeIndexBlock, the narrate stage reads it — but nothing
  // drove the leg between them. A change that rebuilds ctx inside
  // dispatch would drop the block from every expert prompt while
  // both ends stayed green.
  //
  // This runs the real code-graph stage, then the real dispatch
  // stage with an expert override that captures the ctx each
  // expert is handed, and asserts the block survives the trip.
  const symbols = {
    ...GIT_SYMBOLS,
    "impact:src/lib/git.ts": { dependents: ["src/lib/git.test.ts"] },
  };
  const deps = tokenadeIndexDeps({ symbols });

  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...abc",
    featureFlags: { code_graph: true },
  };
  const state = { passed: [], sub: {}, _subWorkflowOf: "sniff", providerApiKey: "fake" };

  await REVIEW_SUB_STAGES.find((s) => s.id === "code-graph").run(ctx, deps, {}, state);
  assert.ok(ctx.tokenadeIndexBlock, "precondition: the stage set the block");

  // Dispatch, with an expert override that records the ctx it saw.
  const expertCtxs = [];
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch").run(
    ctx,
    deps,
    {
      pickExperts: () => ["correctness"],
      runExperts: async (_names, expertCtx) => {
        expertCtxs.push(expertCtx);
        return { findings: [] };
      },
    },
    state,
  );

  assert.ok(expertCtxs.length > 0, "expected at least one expert to run");
  for (const expertCtx of expertCtxs) {
    assert.equal(
      expertCtx.tokenadeIndexBlock,
      ctx.tokenadeIndexBlock,
      "the briefing must survive dispatch unchanged",
    );
  }
});

test("the fetch stage turns the graph off when the flag is off (F3)", async () => {
  // The chain test hard-codes the flag on, so only the index-probe
  // half of the assignment was under test. A drift that dropped
  // `isEnabled` from the fetch stage would leave every test green
  // while the graph tool and its affected-tests block turned on for
  // a tenant outside the rollout.
  const runFetch = async (featureFlags, indexPresent) => {
    const deps = recordingDeps();
    deps.fs = {
      readFile: async () => "fake",
      stat: async () => ({ size: 4096, mtimeMs: 0 }),
    };
    deps.execFile = indexStub(indexPresent);
    await STAGES.find((s) => s.id === "fetch").run(
      { ...fakeCtx, paths: { repoDir: "/work/repo" }, diffRange: "main...abc", featureFlags },
      deps,
      {},
      { passed: [], sub: {}, installationToken: "ghs_x" },
    );
    return deps;
  };

  // Flag on + index -> on. Flag OFF + index -> off (the half that
  // was uncovered). Flag on + no index -> off.
  assert.equal((await runFetch({ code_graph: true }, true)).tokenadeIndexAvailable, true);
  assert.equal((await runFetch({ code_graph: false }, true)).tokenadeIndexAvailable, false);
  assert.equal((await runFetch({ code_graph: true }, false)).tokenadeIndexAvailable, false);
  assert.equal((await runFetch({}, true)).tokenadeIndexAvailable, false);
});

test("the narrate stage renders the graph's affected tests (F2)", async () => {
  // F2: the code-graph stage and the narrate stage are one chain
  // and nothing drove them together. Each was pinned with
  // hand-fed state, so a stage-order or flag-source drift would
  // render the section empty while every unit test stayed green.
  //
  // This drives the real sub-stage, feeds the state it produced
  // into the real narrate stage, and asserts on what the narrator
  // actually receives.
  const symbols = {
    ...GIT_SYMBOLS,
    "impact:src/lib/git.ts": {
      dependents: ["src/lib/git.test.ts", "src/lib/workflow.test.ts"],
    },
  };
  const deps = tokenadeIndexDeps({ symbols });

  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...abc",
    featureFlags: { code_graph: true },
  };
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    // A manifest that declares one test, so the block must carry
    // BOTH sections after the graph stage runs.
    setupManifest: {
      test: [{ name: "unit", run: "bun test", timeoutMs: 60000 }],
      setup: [],
      cacheKeyFiles: [],
    },
  };

  // Stage 1: the real fetch stage — which is what actually sets
  // `deps.tokenadeIndexAvailable` from the flag and the index probe.
  // Hand-feeding it (as this test's first cut did) left the drift
  // the test exists to catch still able to pass green, because the
  // fetch stage was never exercised on this path.
  const fetchDeps = recordingDeps();
  fetchDeps.fs = deps.fs;
  fetchDeps.execFile = deps.execFile;
  await STAGES.find((s) => s.id === "fetch").run(
    ctx,
    fetchDeps,
    {},
    { passed: [], sub: {}, installationToken: "ghs_x" },
  );
  assert.equal(fetchDeps.tokenadeIndexAvailable, true, "fetch stage must resolve the flag + index probe");

  // Stage 2: the real code-graph sub-stage, on the same deps.
  const graphStage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph");
  await graphStage.run(ctx, fetchDeps, {}, state);
  assert.deepEqual(state.affectedTests, ["src/lib/git.test.ts", "src/lib/workflow.test.ts"]);

  // Stage 3: the real narrate stage, with a narrator override that
  // captures the ctx it is handed.
  let narrateCtx = null;
  const narrateStage = REVIEW_SUB_STAGES.find((s) => s.id === "narrate");
  fetchDeps.expertResults = [];
  await narrateStage.run(
    ctx,
    fetchDeps,
    // Signature is (findings, ctx, deps) — ctx is the second arg.
    { narrate: async (_findings, narrateCtxArg) => {
        narrateCtx = narrateCtxArg;
        return fakeReview();
      } },
    state,
  );

  assert.ok(narrateCtx, "expected the narrator override to receive a ctx");
  assert.match(narrateCtx.availableTests, /<available-tests>/, "manifest section kept");
  assert.match(narrateCtx.availableTests, /bun test/);
  assert.match(narrateCtx.availableTests, /<affected-tests>/, "graph section present");
  assert.match(narrateCtx.availableTests, /src\/lib\/git\.test\.ts/);
  // The briefing rides along in the same spread.
  assert.ok(narrateCtx.tokenadeIndexBlock, "briefing reaches the narrator ctx");
});

test("affectedTestsMessage keeps both sections distinct and caps the list", () => {
  // The manifest list is what the repo SUPPORTS; the graph list is
  // what the change NEEDS. Neither replaces the other.
  const section = affectedTestsMessage([
    "a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts",
    "f.test.ts", "g.test.ts", "h.test.ts", "i.test.ts", "j.test.ts",
    "k.test.ts",
  ]);
  assert.match(section, /<affected-tests>/);
  assert.match(section, /<\/affected-tests>/);
  assert.match(section, /repo supports/);
  assert.match(section, /1 more, truncated at 10/);
  assert.equal(section.includes("k.test.ts"), false, "past the cap must not be listed");
  assert.equal(section.includes("j.test.ts"), true, "the 10th must still be listed");
  // Exactly at the cap is not truncation — an inaccurate notice
  // would make the model distrust the list.
  const capped = affectedTestsMessage(
    ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts",
     "f.test.ts", "g.test.ts", "h.test.ts", "i.test.ts", "j.test.ts"],
  );
  assert.doesNotMatch(capped, /truncated/);
  // Empty input renders nothing at all, so the prompt stays
  // byte-identical when there is nothing to add.
  assert.equal(affectedTestsMessage([]), "");
});

test("affectedTestsMessage marks a truncated lookup as partial", () => {
  const msg = affectedTestsMessage(["a.test.ts"], { truncated: true });
  assert.match(msg, /exceeded the 500-file lookup cap/);
  assert.match(msg, /not analyzed/);
  assert.match(msg, /analyzed part of the change/);
  // A truncated answer with no resolved tests still renders the caveat,
  // so an empty partial answer is not silent.
  const empty = affectedTestsMessage([], { truncated: true });
  assert.match(empty, /<affected-tests>/);
  assert.match(empty, /not analyzed/);
  // A failed lookup is a failure notice, never the cap caveat.
  const failed = affectedTestsMessage([], { failed: true });
  assert.match(failed, /affected-test lookup failed/);
  assert.doesNotMatch(failed, /exceeded the 500-file lookup cap/);
});

test("affectedTestsMessage notes source files deleted by the PR", () => {
  const msg = affectedTestsMessage([], { omitted: 2 });
  assert.match(msg, /<affected-tests>/);
  assert.match(msg, /2 changed source file\(s\) were deleted/);
  assert.match(msg, /tests that depended on them are absent/);
});

test("narrate renders a truncated affected-test answer as partial", async () => {
  const deps = recordingDeps();
  deps.tokenadeIndexAvailable = true;
  deps.expertResults = [];
  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    featureFlags: { code_graph: true },
  };
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    setupManifest: {
      test: [{ name: "unit", run: "bun test", timeoutMs: 60000 }],
      setup: [],
      cacheKeyFiles: [],
    },
    affectedTests: [],
    affectedTestsTruncated: true,
  };
  let narrateCtx = null;
  await REVIEW_SUB_STAGES.find((s) => s.id === "narrate").run(
    ctx,
    deps,
    {
      narrate: async (_findings, narrateCtxArg) => {
        narrateCtx = narrateCtxArg;
        return fakeReview();
      },
    },
    state,
  );
  assert.ok(narrateCtx, "expected the narrator override to receive a ctx");
  assert.match(narrateCtx.availableTests, /exceeded the 500-file lookup cap/);
  assert.match(narrateCtx.availableTests, /not analyzed/);
});

test("the structural stage marks a capped change set, and the narrator receives it", async () => {
  // This drives the real sub-stage: reverting
  // `state.affectedTestsTruncated = affected.inputCapped` must fail here.
  const changed = Array.from({ length: AFFECTED_FILES_CAP + 1 }, (_, i) => `src/f${i}.ts`);
  const deps = tokenadeIndexDeps({ present: true });
  deps.execFile = (async (cmd: string, args: string[]) => {
    if (cmd === "git") return { stdout: "", exitCode: 0 };
    if (cmd === "tokenade" && args[0] === "impact") {
      const files = changed
        .slice(0, AFFECTED_FILES_CAP)
        .map((file) => ({ file, dependents: [] }));
      return { stdout: JSON.stringify({ files }), exitCode: 0 };
    }
    if (cmd === "tokenade" && args[0] === "query") {
      return {
        stdout: JSON.stringify({ count: 0, hits: [], callers: [], callers_total: 0 }),
        exitCode: 0,
      };
    }
    return { stdout: "", exitCode: 0 };
  }) as typeof deps.execFile;
  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    featureFlags: { code_graph: true },
    scope: scopeOf("main...abc", changed),
  };
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    setupManifest: {
      test: [{ name: "unit", run: "bun test", timeoutMs: 60000 }],
      setup: [],
      cacheKeyFiles: [],
    },
  };
  await REVIEW_SUB_STAGES.find((s) => s.id === "code-graph")!.run(ctx, deps, {}, state);
  assert.equal(state.affectedTestsTruncated, true, "the stage must carry the cap to the narrator");
  assert.equal(state.affectedTestsFailed, false);

  let narrateCtx = null;
  deps.expertResults = [];
  await REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!.run(
    ctx,
    deps,
    {
      narrate: async (_findings, narrateCtxArg) => {
        narrateCtx = narrateCtxArg;
        return fakeReview();
      },
    },
    state,
  );
  assert.ok(narrateCtx, "expected the narrator override to receive a ctx");
  assert.match(narrateCtx.availableTests, /exceeded the 500-file lookup cap/);
});

test("a failed affected-test lookup is a failure notice, not a cap caveat", async () => {
  const deps = tokenadeIndexDeps({ present: true });
  deps.execFile = (async (cmd: string, args: string[]) => {
    if (cmd === "git") return { stdout: "", exitCode: 0 };
    if (cmd === "tokenade" && args[0] === "impact") return { stdout: "", exitCode: 2 };
    if (cmd === "tokenade" && args[0] === "query") {
      return {
        stdout: JSON.stringify({ count: 0, hits: [], callers: [], callers_total: 0 }),
        exitCode: 0,
      };
    }
    return { stdout: "", exitCode: 0 };
  }) as typeof deps.execFile;
  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    featureFlags: { code_graph: true },
    scope: scopeOf("main...abc", ["src/a.test.ts"]),
  };
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    setupManifest: {
      test: [{ name: "unit", run: "bun test", timeoutMs: 60000 }],
      setup: [],
      cacheKeyFiles: [],
    },
  };
  await REVIEW_SUB_STAGES.find((s) => s.id === "code-graph")!.run(ctx, deps, {}, state);
  assert.equal(state.affectedTestsFailed, true);
  assert.equal(state.affectedTestsTruncated, false, "a failure is not a partial success");

  let narrateCtx = null;
  deps.expertResults = [];
  await REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!.run(
    ctx,
    deps,
    {
      narrate: async (_findings, narrateCtxArg) => {
        narrateCtx = narrateCtxArg;
        return fakeReview();
      },
    },
    state,
  );
  assert.ok(narrateCtx, "expected the narrator override to receive a ctx");
  assert.match(narrateCtx.availableTests, /affected-test lookup failed/);
  assert.doesNotMatch(narrateCtx.availableTests, /exceeded the 500-file lookup cap/);
});

test("each sub-stage has the same contract as a macro stage", () => {
  // The gate / retry / resume machinery is shared between macro
  // and sub stages, so they must expose the same fields.
  for (const stage of REVIEW_SUB_STAGES) {
    assert.equal(typeof stage.id, "string", `${stage.id}: id`);
    assert.ok(
      "statusStage" in stage,
      `${stage.id}: statusStage must be present (null is allowed)`,
    );
    assert.equal(typeof stage.run, "function", `${stage.id}: run`);
    assert.equal(typeof stage.idempotent, "boolean", `${stage.id}: idempotent`);
  }
});

test("sub-stages are silent on the status thread (QUB-93)", () => {
  // The user-visible status thread stays the same. The "review"
  // status line is posted once at the start of the macro sniff
  // stage and covers the whole sub-workflow. No sub-stage posts
  // a new line.
  for (const stage of REVIEW_SUB_STAGES) {
    assert.equal(
      stage.statusStage,
      null,
      `${stage.id} must be silent (statusStage: null) to preserve QUB-93's surface`,
    );
  }
});
