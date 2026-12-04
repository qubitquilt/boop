import { test, after as t_after } from "node:test";
import assert from "node:assert/strict";

import {
  STAGES,
  REVIEW_SUB_STAGES,
  runStages,
  runSubWorkflow,
  checklistUpdatesForStage,
} from "./workflow.ts";
import { configureDispatchCeiling, configureResolvedSkills } from "./experts/registry.ts";
import { renderChunkCoverage } from "./chunking.ts";
import { pickModel } from "./agents_config.ts";
import { makeArtifactRecorder } from "../../scripts/artifact-octokit.ts";
import { writeArtifact } from "../../scripts/artifact-writer.ts";
import type { Finding } from "../types.ts";
import { recordingDeps, fakeOctokit, fakeCtx, fakeReview, runStructuralContext, LEARNINGS_DOC, runLearnings, retriggerStage, runFraming, ANCHOR_DIFF, DELETION_ONLY_DIFF, anchorBlock, reviewAfterNarrate, runNarrateStage, chunkSelection, ROUTING_BANDS, overflowFixtureState, LONG_TLDR, type AnchorFinding } from "./workflow_test_helpers.ts";


// --- BOOP-329: the review-depth tier ---------------------------------

test("the fallback dispatch picks the review depth (BOOP-329)", async () => {
  // The depth is chosen where the panel is budgeted: the fallback
  // skill dispatch, not the plan stage.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { review_depth: true },
    reviewMaxDepth: "apex",
  };
  const deps = recordingDeps();
  const state: any = {
    runStatsDraft: { diffFiles: 2, diffInsertions: 30, diffDeletions: 10 },
    selection: {
      range: "main...x",
      rangeResolved: true,
      decisions: [{ path: "src/app.ts", willReview: true, reason: "review" }],
      reviewedPaths: ["src/app.ts"],
      excludedDecisions: [],
    },
  };
  // The depth is picked in the fallback dispatch path. Run the
  // packet-dispatch stage with no plan: it hits the fallback.
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      pickExperts: () => [],
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
    } as never,
    state,
  );
  assert.equal(state.reviewDepth?.depth, "base");
  assert.equal(state.runStatsDraft.reviewDepth, "base");
});

test("an unmeasured change set gets no review depth (BOOP-329)", async () => {
  // A tier is a decision about a change set somebody measured. A
  // run with no diff shape and no changed paths has no
  // measurement, and an unmeasured diff is not a small diff: it
  // would be pinned at base and its panel cut to two lenses.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { review_depth: true },
  };
  const deps = recordingDeps();
  const state: any = { runStatsDraft: {} };
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      pickExperts: () => [],
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
    } as never,
    state,
  );
  assert.equal(state.reviewDepth, undefined);
  assert.equal(state.runStatsDraft.reviewDepth, undefined);
});

test("an excluded risky path still raises the review depth (BOOP-329)", async () => {
  // The risk floor reads every changed file, not only the ones the
  // selector kept: a migration is often excluded from the review,
  // and it is exactly the file that must raise the floor.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { review_depth: true },
    reviewMaxDepth: "apex",
  };
  const deps = recordingDeps();
  const state: any = {
    runStatsDraft: { diffFiles: 2, diffInsertions: 30, diffDeletions: 10 },
    selection: {
      range: "main...x",
      rangeResolved: true,
      decisions: [
        { path: "src/app.ts", willReview: true, reason: "review" },
        { path: "db/migrations/0042.sql", willReview: false, reason: "unsupported_ext" },
      ],
      reviewedPaths: ["src/app.ts"],
      excludedDecisions: [{ path: "db/migrations/0042.sql", willReview: false, reason: "unsupported_ext" }],
    },
  };
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      pickExperts: () => [],
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
    } as never,
    state,
  );
  assert.equal(state.reviewDepth?.depth, "plus");
  assert.match(state.reviewDepth?.reason ?? "", /risky path/);
});

test("a risky path raises the review depth (BOOP-329)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { review_depth: true },
    // The plan buys the deepest tier, so the picker's choice is
    // the one that lands.
    reviewMaxDepth: "apex",
  };
  const deps = recordingDeps();
  const state: any = {
    runStatsDraft: { diffFiles: 2, diffInsertions: 30, diffDeletions: 10 },
    selection: {
      range: "main...x",
      rangeResolved: true,
      decisions: [{ path: "src/auth/session.ts", willReview: true, reason: "review" }],
      reviewedPaths: ["src/auth/session.ts"],
      excludedDecisions: [],
    },
  };
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      pickExperts: () => [],
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
    } as never,
    state,
  );
  assert.equal(state.reviewDepth?.depth, "plus");
  assert.match(state.reviewDepth?.reason ?? "", /risky path/);
});

test("the tenant's plan caps the review depth (BOOP-329)", async () => {
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { review_depth: true },
    reviewMaxDepth: "base",
  };
  const deps = recordingDeps();
  const state: any = {
    runStatsDraft: { diffFiles: 100, diffInsertions: 5000, diffDeletions: 100 },
    selection: {
      range: "main...x",
      rangeResolved: true,
      decisions: [{ path: "src/app.ts", willReview: true, reason: "review" }],
      reviewedPaths: ["src/app.ts"],
      excludedDecisions: [],
    },
  };
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      pickExperts: () => [],
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
    } as never,
    state,
  );
  assert.equal(state.reviewDepth?.depth, "base");
  assert.match(state.reviewDepth?.reason ?? "", /capped at base/);
});

test("the depth budget caps the dispatch panel (BOOP-329)", async () => {
  // The quota ceiling is module-level state: a quota left behind
  // by another test would narrow the panel to the same three
  // lenses, and the test would pass with the depth block deleted.
  // Bind an explicit tenant quota that does not narrow the panel,
  // and assert the names that survive, not the count.
  configureResolvedSkills(
    JSON.stringify({ quota: 10, skills: [{ name: "naming-clarity" }] }),
  );
  configureDispatchCeiling(null);
  t_after(() => {
    configureResolvedSkills(null);
    configureDispatchCeiling(null);
  });
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: {},
  };
  const deps = recordingDeps();
  const state: any = { reviewDepth: { depth: "base", reason: "test" } };
  let dispatched: string[] = [];
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness", "api-design", "readability", "test-quality"],
      runExperts: async (names: string[]) => {
        dispatched = names;
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.deepEqual(
    dispatched,
    ["correctness", "api-design", "readability"],
    "the base budget keeps the first three lenses",
  );
});

test("the depth budget never widens the panel past the quota (BOOP-329)", async () => {
  // The tenant quota is bound explicitly: the apex budget (10)
  // is wider than the quota (3), so the quota has to be the cap
  // that wins.
  configureResolvedSkills(
    JSON.stringify({ quota: 3, skills: [{ name: "naming-clarity" }] }),
  );
  configureDispatchCeiling(null);
  t_after(() => {
    configureResolvedSkills(null);
    configureDispatchCeiling(null);
  });
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: {},
  };
  const deps = recordingDeps();
  // The apex budget is ten lenses, the tenant quota is three: the
  // effective panel is the smaller of the two.
  const state: any = { reviewDepth: { depth: "apex", reason: "test" } };
  let dispatched: string[] = [];
  await REVIEW_SUB_STAGES.find((s) => s.id === "packet-dispatch")!.run(
    ctx,
    deps as never,
    {
      pickExperts: () => ["correctness", "api-design", "readability", "test-quality", "error-handling", "regression-hunter"],
      runExperts: async (names: string[]) => {
        dispatched = names;
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.deepEqual(
    dispatched,
    ["correctness", "api-design", "readability"],
    "the tier quota caps the panel before the depth budget runs",
  );
});

test("a half-measured change set gets no review depth (BOOP-329)", async () => {
  // The size must be fully measured. A half-measured change set
  // would otherwise read as a small one, be pinned at base, and
  // have its panel cut to two lenses.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { review_depth: true },
    reviewMaxDepth: "apex",
  };
  const deps = recordingDeps();
  const state: any = {
    // The file count is known; the line counts are not.
    runStatsDraft: { diffFiles: 2 },
    selection: {
      range: "main...x",
      rangeResolved: true,
      decisions: [{ path: "src/app.ts", willReview: true, reason: "review" }],
      reviewedPaths: ["src/app.ts"],
      excludedDecisions: [],
    },
  };
  await REVIEW_SUB_STAGES.find((s) => s.id === "plan")!.run(
    ctx,
    deps as never,
    { classify: async () => ({ type: "feature", confidence: "high" }) } as never,
    state,
  );
  assert.equal(state.reviewDepth, undefined);
});

test("unknown changed paths do not narrow the panel (BOOP-329)", async () => {
  // The risk floor raises the tier for a risky change set. When
  // the paths are unknown, the floor cannot be evaluated, and a
  // floor that might have raised the tier must not quietly narrow
  // the panel.
  const ctx: any = {
    ...fakeCtx,
    paths: { repoDir: "/work/repo" },
    diffRange: "main...head",
    featureFlags: { review_depth: true },
    reviewMaxDepth: "apex",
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
      classify: async () => ({ type: "feature", confidence: "high" }),
      pickExperts: () => [],
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
    } as never,
    state,
  );
  assert.equal(state.reviewDepth?.depth, "base");
  assert.equal(state.reviewDepth?.panelNarrowed, false);
  assert.match(state.reviewDepth?.reason ?? "", /risk floor did not apply/);

});
test("a stage whose gate rejects the result is recorded as failed (BOOP-372)", async () => {
  // A gate failure does not throw: withRetry returns after recording
  // the failure. The stage's own outcome is therefore the conjunction
  // of "the stage ran" and "the run is still healthy" — and a stage
  // that never ran must not be recorded as passed.
  const posted: Array<{ stage: string; status?: string }> = [];
  const deps = recordingDeps({
    postStage: async (
      stage: string,
      _ctx: unknown,
      _deps: unknown,
      opts: { status?: string } = {},
    ) => {
      posted.push({ stage, status: opts.status });
    },
  });
  const gated = {
    id: "gated",
    statusStage: null,
    description: "a stage whose gate never opens",
    input: "",
    output: "",
    idempotent: false,
    retryable: false,
    failureMode: "forward" as const,
    gate: async () => ({ ok: false, reason: "the gate says no" }),
    run: async () => {
      throw new Error("the gated stage must not run");
    },
  };
  const state: any = {};

  await runSubWorkflow([gated] as never, { ...fakeCtx }, deps, {} as never, state);

  const end = posted.find((p) => p.status === "failed");
  assert.ok(end, `the gate rejection must be recorded as failed: ${JSON.stringify(posted)}`);
  assert.ok(
    !posted.some((p) => p.status === "passed"),
    `a stage that never ran must not be recorded as passed: ${JSON.stringify(posted)}`,
  );
});
// --- BOOP-373: the durable retry budget ---------------------------------

test("a stage picks its retry budget up where the last pod left it (BOOP-373)", async () => {
  // The budget is durable: the count of the attempts a stage already
  // spent travels with the durable state. A pod that died between two
  // attempts comes back with the count already spent, so the stage
  // gets the attempts that are left and not a fresh budget.
  let attempts = 0;
  const deps = recordingDeps({
    stageMaxAttempts: 3,
    sleep: async () => {},
    postStatus: async (stage, detail) => {
      deps.calls.postStatus.push({ stage, detail });
    },
    cloneRepo: async () => {
      attempts += 1;
      throw new Error("clone failed");
    },
  });
  const state: any = {
    // Two of the three attempts were spent by a pod that died.
    stageAttempts: { fetch: 2 },
  };
  await assert.rejects(
    () =>
      runStages(
        { ...fakeCtx },
        deps,
        {
          makeOctokit: () => fakeOctokit(),
        },
        state,
      ),
    /clone failed/,
  );
  assert.equal(attempts, 1, "the stage gets the one attempt that is left");
  assert.equal(state.stageAttempts.fetch, 3, "the spent count is recorded");
});

test("a stage that spent its whole budget fails closed (BOOP-373)", async () => {
  // The budget is a ceiling, not a per-pod allowance. A stage that
  // already spent all of it must not retry again: a stage that keeps
  // retrying forever is the full workflow failure the budget exists
  // to prevent.
  let attempts = 0;
  const deps = recordingDeps({
    stageMaxAttempts: 3,
    sleep: async () => {},
    postStatus: async (stage, detail) => {
      deps.calls.postStatus.push({ stage, detail });
    },
    cloneRepo: async () => {
      attempts += 1;
      throw new Error("clone failed");
    },
  });
  const state: any = {
    stageAttempts: { fetch: 3 },
  };
  await runStages(
    { ...fakeCtx },
    deps,
    {
      makeOctokit: () => fakeOctokit(),
    },
    state,
  );
  assert.equal(attempts, 0, "the stage must not run again");
  assert.equal(state.parseFailed, true);
  assert.match(String(state.failureReason), /already spent its retry budget/);
  const failed = deps.calls.postStatus.find((c) => c.stage === "failed");
  assert.ok(failed, "expected a failed status post");
  assert.match(failed.detail, /already spent its retry budget/);
});

test("a gate failure spends an attempt too, before the backoff (BOOP-373)", async () => {
  // The attempt is spent whether it failed at the gate or in the
  // run. A gate that keeps rejecting must not buy the stage a fresh
  // budget on every pod.
  //
  // The order is pinned: the count is written BEFORE the pod sleeps.
  // A pod that dies in the backoff must come back with the attempt
  // spent, so the spend cannot move after the sleep.
  const events: string[] = [];
  const stage = {
    id: "gated",
    statusStage: null,
    description: "a stage whose gate never opens",
    input: "",
    output: "",
    idempotent: false,
    retryable: true,
    failureMode: "forward" as const,
    gate: async () => ({ ok: false, reason: "the gate says no" }),
    run: async () => {
      events.push("run");
    },
  };
  const deps = recordingDeps({
    stageMaxAttempts: 2,
    sleep: async () => {
      events.push("backoff");
    },
    fetchImpl: async (url: string, init: RequestInit = {}) => {
      const method = String(init.method || "GET");
      if (String(url).includes("/stage-state")) {
        if (method === "GET") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ run_id: "x", state: [] }),
            text: async () => JSON.stringify({ run_id: "x", state: [] }),
          };
        }
        if (typeof init.body === "string") {
          const body = JSON.parse(init.body) as { attempts?: Record<string, number> };
          events.push(`write:${body.attempts?.["sniff/gated"] ?? 0}`);
        }
        return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    },
  });
  // The sub-workflow runs under its host, and the host is what
  // scopes the attempt count.
  const state: any = { stageAttempts: {}, _subWorkflowOf: "sniff" };
  // The durable write needs a receiver to talk to.
  const ctx = { ...fakeCtx, dashboardUrl: "https://receiver:8080", dashboardToken: "tok" };

  await runSubWorkflow([stage] as never, ctx, deps, {} as never, state);

  // The stage never ran, and the gate failure spent the first
  // attempt before the backoff.
  assert.deepEqual(events, ["write:1", "backoff", "write:2"]);
  assert.equal(state.stageAttempts["sniff/gated"], 2, "both attempts were spent");
});

test("a sub-stage's attempt count is keyed by the macro stage it lives in (BOOP-373)", async () => {
  // The scope is threaded into the retry, not read off a marker: a
  // sub-stage that ran without the marker would land its count on
  // the macro stage's key and its own key would stay 0.
  const events: string[] = [];
  const stage = {
    id: "narrate",
    statusStage: null,
    description: "a sub-stage",
    input: "",
    output: "",
    idempotent: false,
    retryable: true,
    failureMode: "forward" as const,
    gate: async () => ({ ok: true }),
    run: async () => {
      throw new Error("narrator failed");
    },
  };
  const deps = recordingDeps({
    stageMaxAttempts: 2,
    sleep: async () => {
      events.push("backoff");
    },
  });
  const state: any = { stageAttempts: { "sniff/narrate": 1 }, _subWorkflowOf: "sniff" };

  await assert.rejects(
    () => runSubWorkflow([stage] as never, { ...fakeCtx }, deps, {} as never, state),
    /narrator failed/,
  );

  // The one attempt that was left was used, and the last attempt
  // does not back off.
  assert.deepEqual(events, []);
  assert.equal(state.stageAttempts["sniff/narrate"], 2, "the count is keyed by the macro stage");
  assert.equal(state.stageAttempts["narrate"], undefined, "the bare id is not the key");});
// --- BOOP-368 / BOOP-369: the retrigger cascade -------------------------
//
// A retrigger names one stage. The named stage and every stage after
// it re-run, even the ones a prior pod passed. The stages before it
// keep their passed state, except the ones the rest of the pipeline
// needs (handshake, fetch, sniff): a pod that starts fresh has to
// rebuild them.
//
// Without a retrigger the walk keeps the behavior it had: a macro
// stage a prior pod passed stops the run, and a sub-stage a prior pod
// passed is skipped silently.

test("a macro retrigger re-runs the named stage and every stage after it (BOOP-368)", async () => {
  const sequence = [];
  const octokit = {
    calls: { createComment: [], createReviewComment: [] },
    rest: {
      issues: {
        createComment: async (args) => {
          octokit.calls.createComment.push(args);
          sequence.push("createComment");
          return { data: { id: 1, body: args.body } };
        },
      },
      pulls: {
        createReviewComment: async (args) => {
          octokit.calls.createReviewComment.push(args);
          sequence.push("createReviewComment");
          return { data: { id: 1 } };
        },
      },
    },
  };
  const deps = recordingDeps({
    postStatus: async (stage) => sequence.push(`postStatus(${stage})`),
    setOctokit: () => sequence.push("setOctokit"),
    cloneRepo: async (_token, _ctx, d) => {
      sequence.push("cloneRepo");
      await d.postStatus("clone");
    },
  });
  const overrides = {
    makeOctokit: () => octokit,
    runNarrator: async (_apiKey, _ctx, d) => {
      sequence.push("runNarrator");
      await d.postStatus("review");
      return fakeReview();
    },
  };
  // A prior pod got as far as the review. The retrigger names the
  // summary stage, so the summary and the stages after it run again.
  const state = {
    passed: ["handshake", "fetch", "sniff"],
    inheritedPassed: ["handshake", "fetch", "sniff"],
    sub: { sniff: ["survey"] },
    inheritedSub: { sniff: ["survey"] },
  };
  const ctx = { ...fakeCtx, retriggerStage: "summary", retriggerScope: null };

  await runStages(ctx as never, deps, overrides as never, state as never);

  // The run did not abort: the retrigger replaced the duplicate
  // detection.
  assert.equal(state.parseFailed, undefined);
  assert.ok(
    !deps.calls.errlog.some((c) => c.stage === "abort"),
    "a retrigger must not abort the run",
  );
  // The stages the pipeline needs were rebuilt, and the retriggered
  // stage and the ones after it ran.
  assert.ok(sequence.includes("setOctokit"), "handshake re-ran");
  assert.ok(sequence.includes("cloneRepo"), "fetch re-ran");
  assert.ok(sequence.includes("runNarrator"), "the review was rebuilt");
  assert.ok(sequence.includes("createComment"), "the summary re-ran");
  assert.ok(sequence.includes("createReviewComment"), "the inlines re-ran");
});

test("a macro retrigger keeps the stages before it that the pipeline does not need (BOOP-368)", async () => {
  const sequence = [];
  const octokit = {
    calls: { createComment: [], createReviewComment: [] },
    rest: {
      issues: {
        createComment: async (args) => {
          octokit.calls.createComment.push(args);
          sequence.push("createComment");
          return { data: { id: 1, body: args.body } };
        },
      },
      pulls: {
        createReviewComment: async (args) => {
          octokit.calls.createReviewComment.push(args);
          sequence.push("createReviewComment");
          return { data: { id: 1 } };
        },
      },
    },
  };
  const deps = recordingDeps({
    postStatus: async (stage) => sequence.push(`postStatus(${stage})`),
    cloneRepo: async (_token, _ctx, d) => {
      sequence.push("cloneRepo");
      await d.postStatus("clone");
    },
  });
  const overrides = {
    makeOctokit: () => octokit,
    runNarrator: async (_apiKey, _ctx, d) => {
      sequence.push("runNarrator");
      await d.postStatus("review");
      return fakeReview();
    },
  };
  // A prior pod posted the summary. The retrigger names the inlines
  // stage, so the summary keeps its posted state and only the
  // inlines (and the stages after them) run again.
  const state = {
    passed: ["handshake", "fetch", "sniff", "summary"],
    inheritedPassed: ["handshake", "fetch", "sniff", "summary"],
    sub: { sniff: ["survey"] },
    inheritedSub: { sniff: ["survey"] },
  };
  const ctx = { ...fakeCtx, retriggerStage: "inlines", retriggerScope: null };

  await runStages(ctx as never, deps, overrides as never, state as never);

  assert.equal(state.parseFailed, undefined);
  assert.ok(sequence.includes("runNarrator"), "the review was rebuilt");
  assert.ok(
    !sequence.includes("createComment"),
    "the summary was posted before; the cascade starts after it",
  );
  assert.ok(sequence.includes("createReviewComment"), "the inlines re-ran");
});

test("a sub-stage retrigger re-runs the named sub-stage and the ones after it (BOOP-369)", async () => {
  const ran = [];
  // The ids are the runner's real sub-stage ids: the retrigger is
  // resolved against the real list, so a name the runner does not
  // know starts no cascade.
  const stages = [
    retriggerStage(ran, "survey"),
    retriggerStage(ran, "packet-dispatch"),
    retriggerStage(ran, "gather"),
  ];
  const deps = recordingDeps();
  // A prior pod passed the first two sub-stages. The retrigger names
  // the second one, so the second and the third run again and the
  // first keeps its passed state.
  const state = {
    passed: [],
    inheritedPassed: [],
    sub: { sniff: ["survey", "packet-dispatch"] },
    inheritedSub: { sniff: ["survey", "packet-dispatch"] },
    _subWorkflowOf: "sniff",
  };
  const ctx = { ...fakeCtx, retriggerStage: "packet-dispatch", retriggerScope: "sniff" };

  await runSubWorkflow(stages as never, ctx as never, deps, {} as never, state as never);

  assert.deepEqual(ran, ["packet-dispatch", "gather"]);
});

test("without a retrigger the sub-stages a prior pod passed stay skipped (BOOP-369)", async () => {
  const ran = [];
  const stages = [
    retriggerStage(ran, "survey"),
    retriggerStage(ran, "packet-dispatch"),
    retriggerStage(ran, "gather"),
  ];
  const deps = recordingDeps();
  const state = {
    passed: [],
    inheritedPassed: [],
    sub: { sniff: ["survey", "packet-dispatch"] },
    inheritedSub: { sniff: ["survey", "packet-dispatch"] },
    _subWorkflowOf: "sniff",
  };
  const ctx = { ...fakeCtx, retriggerStage: null, retriggerScope: null };

  await runSubWorkflow(stages as never, ctx as never, deps, {} as never, state as never);

  assert.deepEqual(ran, ["gather"]);
});

test("a retrigger that names a stage the runner does not know fails the run (BOOP-368)", async () => {
  const ran = [];
  const stages = [retriggerStage(ran, "survey"), retriggerStage(ran, "packet-dispatch")];
  const deps = recordingDeps();
  const state = {
    passed: [],
    inheritedPassed: [],
    sub: { sniff: ["survey"] },
    inheritedSub: { sniff: ["survey"] },
    _subWorkflowOf: "sniff",
  };
  const ctx = { ...fakeCtx, retriggerStage: "no-such-stage", retriggerScope: "sniff" };

  await runSubWorkflow(stages as never, ctx as never, deps, {} as never, state as never);

  // The unknown name starts the cascade nowhere, and the run says
  // so instead of reading the request as "no retrigger".
  assert.deepEqual(ran, [], "no stage may run on an unknown retrigger");
  assert.equal(state.parseFailed, true);
  assert.match(
    String(state.failureReason),
    /the retrigger names a stage this runner does not know: no-such-stage/,
  );
});

test("a retrigger whose scope the runner does not know fails the run (BOOP-368)", async () => {
  // The request is resolved as a whole. An unknown scope must not
  // escalate a sub-stage retrigger into a macro one: the cascade
  // would move in the opposite direction from the request.
  const ran = [];
  const stages = [retriggerStage(ran, "survey"), retriggerStage(ran, "packet-dispatch")];
  const deps = recordingDeps();
  const state = {
    passed: [],
    inheritedPassed: [],
    sub: { sniff: ["survey"] },
    inheritedSub: { sniff: ["survey"] },
    _subWorkflowOf: "sniff",
  };
  const ctx = { ...fakeCtx, retriggerStage: "packet-dispatch", retriggerScope: "no-such-scope" };

  await runSubWorkflow(stages as never, ctx as never, deps, {} as never, state as never);

  // The message names the field that was wrong: the stage was fine,
  // the scope was not.
  assert.deepEqual(ran, [], "no stage may run on an unknown scope");
  assert.equal(state.parseFailed, true);
  assert.match(
    String(state.failureReason),
    /the retrigger names a scope this runner does not know: no-such-scope/,
  );
});

test("a retrigger that names a stage the runner does not know fails the run on the macro path (BOOP-368)", async () => {
  // The request names a stage this runner does not have. The run
  // says so. Reading the request as "no retrigger" instead would
  // find the prior pod's state and post the duplicate-detection
  // abort — a message about another pod for a request that named a
  // stage that does not exist.
  const deps = recordingDeps({
    postStatus: async (stage, detail) => {
      deps.calls.postStatus.push({ stage, detail });
    },
  });
  const state: any = { passed: ["handshake", "fetch"], inheritedPassed: ["handshake", "fetch"] };
  const ctx = { ...fakeCtx, retriggerStage: "no-such-stage", retriggerScope: null };

  const result = await runStages(ctx as never, deps, {} as never, state as never);

  assert.equal(result.parseFailed, true);
  assert.match(
    String(result.failureReason),
    /the retrigger names a stage this runner does not know: no-such-stage/,
  );
  const failed = deps.calls.postStatus.find((c) => c.stage === "failed");
  assert.ok(failed, "expected a failed status post");
  assert.match(failed.detail, /does not know/);
  assert.doesNotMatch(failed.detail, /another pod already passed/);});
