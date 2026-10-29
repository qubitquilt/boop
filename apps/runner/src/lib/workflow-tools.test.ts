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
  deps.execFile = async () => ({ stdout: "", exitCode: 0 });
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
  assert.equal(deps.codeGraphAvailable, true);

  // ...and the registered tool set matches what the prompt claims.
  const registered = buildAgentTools(ctx, deps).map(toolName).sort();
  assert.deepEqual(registered, ["code_graph", "git_diff", "git_log", "read_file", "run_command"]);
  assert.ok(await promptAdvertises("code_graph", deps), "prompt must advertise code_graph");
  assert.ok(await promptAdvertises("git_log", deps), "prompt must advertise git_log");

  // Flag off -> neither is registered, and the prompt says neither.
  const offDeps = { ...deps, featureFlags: { code_graph: false }, codeGraphAvailable: false };
  const offCtx = { ...ctx, featureFlags: { code_graph: false } };
  const offRegistered = buildAgentTools(offCtx, offDeps).map(toolName).sort();
  assert.deepEqual(offRegistered, ["git_diff", "read_file", "run_command"]);
  assert.equal(await promptAdvertises("git_log", offDeps), false);
  assert.equal(await promptAdvertises("code_graph", offDeps), false);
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
    codeGraphBriefing: { text: "<code-graph/>", symbolCount: 3, unresolved: 1 },
  };
  assert.deepEqual(checklistUpdatesForStage(fakeCtx, withBriefing, "code-graph"), {});
});

test("affectedTests is computed even when the briefing cannot resolve (F1)", async () => {
  // The two features are independent. A PR touching only a barrel
  // file or a manifest has no resolvable SYMBOL but a perfectly
  // good affected-test answer; putting the affected call below the
  // briefing's early return silently dropped it.
  const symbols = {
    affected: { changedFiles: ["src/index.ts"], affectedTests: ["src/index.test.ts"] },
    // No `callers:*` / `callees:*` entries -> briefing is null.
  };
  const deps = recordingDeps();
  deps.fs = { readFile: async () => "fake", stat: async () => ({ size: 4096, mtimeMs: 0 }) };
  deps.execFile = async (cmd, args) => {
    if (cmd === "git") return { stdout: "src/index.ts\n", exitCode: 0 };
    const rest = args[0] === "-p" ? args.slice(2) : args;
    if (rest[0] === "sync") return { stdout: "", exitCode: 0 };
    if (rest[0] === "status") {
      return { stdout: JSON.stringify({ initialized: true, fileCount: 495 }), exitCode: 0 };
    }
    const payload = rest[0] === "affected" ? symbols.affected : symbols[rest[0] + ":" + rest[1]];
    return payload
      ? { stdout: JSON.stringify(payload), exitCode: 0 }
      : { stdout: JSON.stringify({ targets: [] }), exitCode: 0 };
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

  // No briefing...
  assert.equal(state.codeGraphBriefing, undefined);
  assert.equal(ctx.codeGraphBlock, undefined);
  // ...but the affected tests are still there.
  assert.deepEqual(state.affectedTests, ["src/index.test.ts"]);
});

test("the code-graph stage populates affectedTests from the diff (BOOP-110)", async () => {
  const symbols = {
    ...GIT_SYMBOLS,
    affected: {
      changedFiles: ["src/lib/git.ts"],
      affectedTests: ["src/lib/git.test.ts", "src/lib/workflow.test.ts"],
    },
  };
  const deps = codeGraphDeps({ symbols });
  const execCalls = [];
  deps.execFile = async (cmd, args) => {
    execCalls.push({ cmd, args });
    if (cmd === "git") return { stdout: "src/lib/git.ts\n", exitCode: 0 };
    const rest = args[0] === "-p" ? args.slice(2) : args;
    if (rest[0] === "sync") return { stdout: "", exitCode: 0 };
    if (rest[0] === "status") {
      return { stdout: JSON.stringify({ initialized: true, fileCount: 495 }), exitCode: 0 };
    }
    // `affected` is keyed by subcommand alone (it takes --stdin,
    // not a symbol name).
    const payload = rest[0] === "affected" ? symbols.affected : symbols[rest[0] + ":" + rest[1]];
    return payload
      ? { stdout: JSON.stringify(payload), exitCode: 0 }
      : { stdout: JSON.stringify({ targets: [] }), exitCode: 0 };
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
  assert.deepEqual(state.affectedTests, ["src/lib/git.test.ts", "src/lib/workflow.test.ts"]);
  // It must be the `--stdin` form so the graph traces the diff's
  // own file list.
  // Files go in as argv, not `--stdin`: node's execFile has no
  // `input` option, so a `--stdin` call would read EOF and return
  // nothing. Verified against v1.6.2 — argv form returns the same
  // payload the piped form does.
  const affectedCall = execCalls.find((c) => c.args.includes("affected"));
  assert.ok(affectedCall);
  assert.equal(affectedCall.args.includes("--stdin"), false, "--stdin is unusable through execFile");
  assert.ok(affectedCall.args.includes("src/lib/git.ts"), "the changed file must be passed as an arg");
});

test("the graph is synced before either query runs (O1)", async () => {
  // The index is built from the BASE ref at onboarding, so before
  // the sync anything the PR adds is not in the graph. Measured
  // against v1.6.2: `affected` on a newly added `src/added.ts`
  // returns `[]` pre-sync and `["src/added.test.ts"]` post-sync.
  //
  // Honest scope note: `affected` also echoes any input file that
  // is itself a test file, so when a PR adds a module AND its
  // sibling test the pre-sync answer is already right. The sync
  // makes the query correct in general rather than by coincidence.
  // What this test pins is the ordering itself, so the decision
  // cannot silently invert.
  const execCalls = [];
  const deps = recordingDeps();
  deps.fs = { readFile: async () => "fake", stat: async () => ({ size: 4096, mtimeMs: 0 }) };
  deps.execFile = async (cmd, args) => {
    execCalls.push({ cmd, args });
    if (cmd === "git") return { stdout: "src/added.ts\n", exitCode: 0 };
    const rest = args[0] === "-p" ? args.slice(2) : args;
    if (rest[0] === "sync") return { stdout: "", exitCode: 0 };
    if (rest[0] === "status") {
      return { stdout: JSON.stringify({ initialized: true, fileCount: 495 }), exitCode: 0 };
    }
    if (rest[0] === "affected") {
      return {
        stdout: JSON.stringify({ affectedTests: ["src/added.test.ts"] }),
        exitCode: 0,
      };
    }
    return { stdout: JSON.stringify({ targets: [] }), exitCode: 0 };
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

  const syncIdx = execCalls.findIndex((c) => c.args.includes("sync"));
  const affectedIdx = execCalls.findIndex((c) => c.args.includes("affected"));
  const callersIdx = execCalls.findIndex((c) => c.args.includes("callers"));
  assert.ok(syncIdx >= 0, "expected a sync call");
  assert.ok(affectedIdx > syncIdx, "affected must run AFTER the sync");
  assert.ok(
    callersIdx === -1 || callersIdx > syncIdx,
    "briefing queries must run after the sync too",
  );
  // Exactly one sync: the briefing is told the graph is already
  // current rather than paying for a second one.
  assert.equal(execCalls.filter((c) => c.args.includes("sync")).length, 1);
});

test("no index means no graph subprocesses at all (F2)", async () => {
  // The stage promises a repo onboarded before BOOP-107 never gets
  // an index built mid-review. Verified against v1.6.2 that
  // `codegraph sync` refuses on an uninitialized repo and does not
  // create `.codegraph/` — so the promise holds today. This pins
  // it structurally, so a CLI that starts auto-initializing cannot
  // quietly break the invariant.
  //
  // It also pins the cost claim: an index-less repo should not pay
  // for a failing sync and a failing affected query.
  const calls = [];
  const deps = recordingDeps();
  deps.fs = { readFile: async () => "fake", stat: async () => { throw new Error("ENOENT"); } };
  deps.execFile = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "git") return { stdout: "src/lib/git.ts\n", exitCode: 0 };
    return { stdout: "", exitCode: 0 };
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

  const graphCalls = calls.filter((c) => c.cmd === "codegraph");
  assert.equal(graphCalls.length, 0, `expected zero codegraph calls, got ${JSON.stringify(graphCalls)}`);
  assert.equal(state.affectedTests, undefined);
  assert.equal(state.codeGraphBriefing, undefined);
});

test("a failed sync is not reported as synced (F1)", async () => {
  // F1: `synced: true` was passed unconditionally, so a failed sync
  // left both queries reading the base graph with no signal — the
  // exact staleness this stage exists to prevent. The result is
  // now threaded through.
  const calls = [];
  const deps = recordingDeps();
  deps.fs = { readFile: async () => "fake", stat: async () => ({ size: 4096, mtimeMs: 0 }) };
  deps.execFile = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "git") return { stdout: "src/lib/git.ts\n", exitCode: 0 };
    const rest = args[0] === "-p" ? args.slice(2) : args;
    // First sync fails (e.g. lock held), the briefing's retry works.
    if (rest[0] === "sync") {
      return calls.filter((c) => c.args.includes("sync")).length === 1
        ? { stdout: "", exitCode: 1 }
        : { stdout: "", exitCode: 0 };
    }
    if (rest[0] === "status") {
      return { stdout: JSON.stringify({ initialized: true, fileCount: 495 }), exitCode: 0 };
    }
    if (rest[0] === "affected") {
      return { stdout: JSON.stringify({ affectedTests: ["a.test.ts"] }), exitCode: 0 };
    }
    return { stdout: JSON.stringify({ targets: [] }), exitCode: 0 };
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph");
  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...abc",
    featureFlags: { code_graph: true },
  };
  await stage.run(ctx, deps, {}, {});

  // The stage's sync failed, so it must not claim success — the
  // briefing then performs its own rather than trusting the flag.
  assert.equal(
    calls.filter((c) => c.args.includes("sync")).length,
    2,
    "a failed sync must be retried by the briefing, not swallowed",
  );
  // And the failure is visible in the log rather than silent.
  assert.ok(
    deps.calls.log.some((l) => /sync failed/.test(l.msg)),
    "a failed sync must be logged",
  );
});

test("the graph block survives dispatch into the expert prompts (O1)", async () => {
  // The chain test pins both ends — the stage writes
  // ctx.codeGraphBlock, the narrate stage reads it — but nothing
  // drove the leg between them. A change that rebuilds ctx inside
  // dispatch would drop the block from every expert prompt while
  // both ends stayed green.
  //
  // This runs the real code-graph stage, then the real dispatch
  // stage with an expert override that captures the ctx each
  // expert is handed, and asserts the block survives the trip.
  const symbols = {
    ...GIT_SYMBOLS,
    affected: { changedFiles: ["src/lib/git.ts"], affectedTests: ["src/lib/git.test.ts"] },
  };
  const deps = codeGraphDeps({ symbols });
  deps.execFile = async (cmd, args) => {
    if (cmd === "git") return { stdout: "src/lib/git.ts\n", exitCode: 0 };
    const rest = args[0] === "-p" ? args.slice(2) : args;
    if (rest[0] === "sync") return { stdout: "", exitCode: 0 };
    if (rest[0] === "status") {
      return { stdout: JSON.stringify({ initialized: true, fileCount: 495 }), exitCode: 0 };
    }
    const payload = rest[0] === "affected" ? symbols.affected : symbols[rest[0] + ":" + rest[1]];
    return payload
      ? { stdout: JSON.stringify(payload), exitCode: 0 }
      : { stdout: JSON.stringify({ targets: [] }), exitCode: 0 };
  };

  const ctx = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...abc",
    featureFlags: { code_graph: true },
  };
  const state = { passed: [], sub: {}, _subWorkflowOf: "sniff", openrouterApiKey: "fake" };

  await REVIEW_SUB_STAGES.find((s) => s.id === "code-graph").run(ctx, deps, {}, state);
  assert.ok(ctx.codeGraphBlock, "precondition: the stage set the block");

  // Dispatch, with an expert override that records the ctx it saw.
  const expertCtxs = [];
  await REVIEW_SUB_STAGES.find((s) => s.id === "dispatch").run(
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
      expertCtx.codeGraphBlock,
      ctx.codeGraphBlock,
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
      stat: async () => {
        if (!indexPresent) throw new Error("ENOENT");
        return { size: 4096, mtimeMs: 0 };
      },
    };
    deps.execFile = async () => ({ stdout: "", exitCode: 0 });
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
  assert.equal((await runFetch({ code_graph: true }, true)).codeGraphAvailable, true);
  assert.equal((await runFetch({ code_graph: false }, true)).codeGraphAvailable, false);
  assert.equal((await runFetch({ code_graph: true }, false)).codeGraphAvailable, false);
  assert.equal((await runFetch({}, true)).codeGraphAvailable, false);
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
    affected: {
      changedFiles: ["src/lib/git.ts"],
      affectedTests: ["src/lib/git.test.ts", "src/lib/workflow.test.ts"],
    },
  };
  const deps = codeGraphDeps({ symbols });
  deps.execFile = async (cmd, args) => {
    if (cmd === "git") return { stdout: "src/lib/git.ts\n", exitCode: 0 };
    const rest = args[0] === "-p" ? args.slice(2) : args;
    if (rest[0] === "sync") return { stdout: "", exitCode: 0 };
    if (rest[0] === "status") {
      return { stdout: JSON.stringify({ initialized: true, fileCount: 495 }), exitCode: 0 };
    }
    const payload = rest[0] === "affected" ? symbols.affected : symbols[rest[0] + ":" + rest[1]];
    return payload
      ? { stdout: JSON.stringify(payload), exitCode: 0 }
      : { stdout: JSON.stringify({ targets: [] }), exitCode: 0 };
  };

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
    openrouterApiKey: "fake",
    // A manifest that declares one test, so the block must carry
    // BOTH sections after the graph stage runs.
    setupManifest: {
      test: [{ name: "unit", run: "bun test", timeoutMs: 60000 }],
      setup: [],
      cacheKeyFiles: [],
    },
  };

  // Stage 1: the real fetch stage — which is what actually sets
  // `deps.codeGraphAvailable` from the flag and the index probe.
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
  assert.equal(fetchDeps.codeGraphAvailable, true, "fetch stage must resolve the flag + index probe");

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
  assert.ok(narrateCtx.codeGraphBlock, "briefing reaches the narrator ctx");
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
