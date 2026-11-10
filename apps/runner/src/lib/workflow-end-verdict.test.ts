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


// --- BOOP-371: the stage-completion verdict -------------------------------

test("a stage's completion is recorded as a verdict (BOOP-371)", async () => {
  // The gate's answer is the default: the stage ran and the gate
  // accepted it. With the decision on, the decisions API can record
  // a different one.
  const asked: string[] = [];
  const states: unknown[] = [];
  const instructions: string[] = [];
  const deps = recordingDeps({
    env: { OPENROUTER_API_KEY: "test-key", BOOP_DECISION_STAGE_VERDICT: "1" },
    decide: async (req) => {
      const questions = (req as { questions: Record<string, { instructions?: string }> }).questions;
      asked.push(Object.keys(questions)[0] || "");
      instructions.push(String(questions.stage_verdict?.instructions ?? ""));
      states.push((req as { state?: unknown }).state);
      return {
        answers: {
          stage_verdict: { type: "choice", choice: "incomplete", confidence: 0.9 },
        },
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  const octokit = fakeOctokit();
  const state: any = {};
  await runStages(
    { ...fakeCtx },
    deps,
    {
      makeOctokit: () => octokit,
      runNarrator: async () => ({
        summary: "## TL;DR\nLooks good.",
        inlineComments: [],
        confidence: "high",
      }),
    },
    state,
  );
  assert.ok(
    asked.includes("stage_verdict"),
    `the stage verdict must reach the decisions API: ${JSON.stringify(asked)}`,
  );
  assert.equal(state.stageVerdicts?.["sniff/narrate"], "incomplete");
  // The decision is told what the stage produced, never the answer.
  const narrate = states.find(
    (s) => (s as { stage?: string })?.stage === "narrate",
  ) as { outcome?: string } | undefined;
  assert.ok(narrate, "the narrate stage must be judged on what it produced");
  assert.match(String(narrate.outcome), /a review of \d+ characters/);
  assert.doesNotMatch(String(narrate.outcome), /complete|incomplete/);
  // The model reads the instructions, so the outcome has to be in
  // them: a request that carried the outcome only in the state
  // would ask the model to judge nothing.
  const narratePrompt = instructions.find((text) =>
    text.startsWith('The workflow stage "narrate"'),
  );
  assert.ok(narratePrompt, "the narrate stage must be asked about");
  assert.match(narratePrompt, /a review of \d+ characters/);
});

test("a macro stage's verdict is keyed by its own id (BOOP-371)", async () => {
  // The key convention: a macro stage by its bare id, a sub-stage by
  // the macro stage it lives in. A drop of the convention for one of
  // them would book the verdict on the wrong row.
  const deps = recordingDeps({
    env: { OPENROUTER_API_KEY: "test-key", BOOP_DECISION_STAGE_VERDICT: "1" },
    decide: async () => ({
      answers: {
        stage_verdict: { type: "choice", choice: "complete", confidence: 0.9 },
      },
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const octokit = fakeOctokit();
  const state: any = {};
  await runStages(
    { ...fakeCtx },
    deps,
    {
      makeOctokit: () => octokit,
      runNarrator: async () => ({
        summary: "## TL;DR\nLooks good.",
        inlineComments: [],
        confidence: "high",
      }),
    },
    state,
  );
  assert.equal(state.stageVerdicts?.handshake, "complete");
});

test("the stage verdict issues no request when its switch is off (BOOP-371)", async () => {
  let called = 0;
  const deps = recordingDeps({
    env: { OPENROUTER_API_KEY: "test-key" },
    decide: async (req) => {
      // Only the stage-verdict decision is this test's subject. The
      // classifier asks for the PR type on its own account.
      const questions = (req as { questions?: Record<string, unknown> }).questions ?? {};
      if (questions.stage_verdict) called += 1;
      return { answers: {}, usage: { input_tokens: 1, output_tokens: 1 } };
    },
  });
  const octokit = fakeOctokit();
  const state: any = {};
  await runStages(
    { ...fakeCtx },
    deps,
    {
      makeOctokit: () => octokit,
      runNarrator: async () => ({
        summary: "## TL;DR\nLooks good.",
        inlineComments: [],
        confidence: "high",
      }),
    },
    state,
  );
  assert.equal(called, 0, "the decision ships dark");
  assert.equal(state.stageVerdicts, undefined, "no verdict is recorded when the switch is off");
});

test("the checkpoint's own answer is what the decision reads (BOOP-371)", async () => {
  // The checkpoint is the narrowing decision: the review covers the
  // whole diff, or only the delta. The decision has to be told that
  // answer, or it is told nothing it can judge.
  const states: Array<{ stage?: string; outcome?: string }> = [];
  const deps = recordingDeps({
    env: { OPENROUTER_API_KEY: "test-key", BOOP_DECISION_STAGE_VERDICT: "1" },
    decide: async (req) => {
      states.push((req as { state?: { stage?: string; outcome?: string } }).state!);
      return {
        answers: {
          stage_verdict: { type: "choice", choice: "complete", confidence: 0.9 },
        },
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  const checkpoint = {
    id: "checkpoint",
    statusStage: null,
    description: "Decide whether the review covers the whole diff. The checkpoint answers with the diff itself.",
    input: "",
    output: "",
    idempotent: false,
    retryable: false,
    failureMode: "forward" as const,
    gate: async () => ({ ok: true }),
    run: async () => {},
  };
  const state: any = { _subWorkflowOf: "sniff" };

  await runSubWorkflow(
    [checkpoint] as never,
    { ...fakeCtx, checkpointAllowsNarrowing: true } as never,
    deps,
    {} as never,
    state,
  );

  const asked = states.find((s) => s.stage === "checkpoint");
  assert.ok(asked, "the checkpoint must be judged");
  assert.match(
    String(asked.outcome),
    /the review covers the delta since the previous head/,
    `the outcome must carry the checkpoint's own answer: ${JSON.stringify(asked)}`,
  );
  assert.doesNotMatch(String(asked.outcome), /complete|incomplete/);});

test("the stage row carries the attempts the stage spent (BOOP-373)", async () => {
  // The stage row's attempt count is the budget the stage spent, and
  // the console draws it as the stage's tries. A row that always
  // reads 0 says no stage ever retried.
  const posted: Array<{ stage: string; status?: string; attempts?: number; scope?: string }> = [];
  const deps = recordingDeps({
    stageMaxAttempts: 3,
    sleep: async () => {},
    postStage: async (
      stage: string,
      _ctx: unknown,
      _deps: unknown,
      opts: { status?: string; attempts?: number; scope?: string } = {},
    ) => {
      posted.push({ stage, status: opts.status, attempts: opts.attempts, scope: opts.scope });
    },
  });
  let calls = 0;
  const stage = {
    id: "flaky",
    statusStage: null,
    description: "a stage that fails twice",
    input: "",
    output: "",
    idempotent: false,
    retryable: true,
    failureMode: "forward" as const,
    gate: async () => ({ ok: true }),
    run: async () => {
      calls += 1;
      if (calls < 3) throw new Error(`flaky ${calls}`);
    },
  };
  // The sub-workflow runs under its host, and the host is what
  // scopes the attempt count.
  const state: any = { stageAttempts: {}, _subWorkflowOf: "sniff" };
  const ctx = { ...fakeCtx, dashboardUrl: "https://receiver:8080", dashboardToken: "tok" };

  await runSubWorkflow([stage] as never, ctx, deps, {} as never, state);

  // BOOP-413: both posts of the stage — the start and the end — carry
  // the scope. A start post that forgets it writes the row under the
  // macro scope before the end post lands on the right key, and the
  // end post then lands beside it instead of on it — two rows for one
  // stage.
  const started = posted.find((p) => p.status === "running");
  assert.ok(started, `the stage must post its start: ${JSON.stringify(posted)}`);
  assert.equal(started.scope, "sniff", "the start post must carry the stage's scope");
  const ended = posted.find((p) => p.status === "passed");
  assert.ok(ended, `the stage must post its end: ${JSON.stringify(posted)}`);
  // The count is the budget the stage spent: the two attempts it
  // burned before the one that worked.
  assert.equal(ended.attempts, 2, "the row must carry the budget the stage spent");
  assert.equal(ended.scope, "sniff", "the row must carry the stage's scope");
});

test("the sub-stage host list is one map (BOOP-368)", async () => {
  // The resolver that reads a retrigger's stage name and the macro
  // stage that runs the sub-workflow have to agree about which
  // sub-stage lives where. One map, so they cannot drift.
  const { subStagesFor } = await import("./workflow.ts");
  const hosted = subStagesFor("sniff");
  assert.ok(hosted.length > 0, "the sniff stage hosts sub-stages");
  assert.ok(
    hosted.some((s) => s.id === "narrate"),
    `the sniff stage hosts the narrate sub-stage: ${hosted.map((s) => s.id).join(", ")}`,
  );
  // A scope that hosts nothing answers with an empty list, not a
  // null that reads as "the scope is unknown".
  assert.deepEqual(subStagesFor("no-such-scope"), []);
});

test("a sub-workflow without a host posts the scope its budget is keyed under (BOOP-373)", async () => {
  // The sub-workflow always runs under its host, so this is a guard
  // on the invariant. The row still has to agree with the budget:
  // the scope it posts is the scope the count is booked under, or
  // the next pod re-keys the count under a different scope and
  // hands the stage a fresh budget.
  const posted: Array<{ stage: string; status?: string; attempts?: number; scope?: string }> = [];
  const deps = recordingDeps({
    sleep: async () => {},
    postStage: async (
      stage: string,
      _ctx: unknown,
      _deps: unknown,
      opts: { status?: string; attempts?: number; scope?: string } = {},
    ) => {
      posted.push({ stage, status: opts.status, attempts: opts.attempts, scope: opts.scope });
    },
  });
  let calls = 0;
  const stage = {
    id: "orphan",
    statusStage: null,
    description: "a sub-stage with no host",
    input: "",
    output: "",
    idempotent: false,
    // The stage burns an attempt, so the budget has something to
    // book: the count is written when an attempt is spent.
    retryable: true,
    failureMode: "forward" as const,
    gate: async () => ({ ok: true }),
    run: async () => {
      calls += 1;
      if (calls < 2) throw new Error("flaky");
    },
  };
  // No _subWorkflowOf: the sub-workflow ran without its host.
  const state: any = { stageAttempts: {} };

  await runSubWorkflow([stage] as never, { ...fakeCtx }, deps, {} as never, state);

  const ended = posted.find((p) => p.status === "passed");
  assert.ok(ended, `the stage must post its end: ${JSON.stringify(posted)}`);
  assert.equal(
    ended.scope,
    "unscoped",
    "the row must carry the scope the budget is booked under",
  );
  // The budget itself: the count is booked under the scope the row
  // carries, so the next pod re-keys it the same way.
  assert.equal(
    state.stageAttempts?.["unscoped/orphan"],
    1,
    "the budget must be booked under the scope the row carries",
  );
});

test("a hostless sub-stage's artifacts carry the unscoped scope (BOOP-372)", async () => {
  // The row and the artifacts have to agree about the scope. A row
  // that says "unscoped" and artifacts that say "" leave the timeline
  // with no artifacts for the row.
  const setStageCalls: Array<{ stage: string | null; scope?: string }> = [];
  const stage = {
    id: "orphan",
    statusStage: null,
    description: "a sub-stage with no host",
    input: "",
    output: "",
    idempotent: false,
    retryable: false,
    failureMode: "forward" as const,
    gate: async () => ({ ok: true }),
    run: async () => {},
  };

  // The empty string is the input that tells the two guard forms
  // apart: a truthiness guard reads it as "no host" and a null check
  // reads it as a host. The state never carries an empty host, so
  // this is the only way to pin which one the code does.
  const errlogged: string[] = [];
  const depsWithLog = recordingDeps({
    errlog: (kind: string) => {
      errlogged.push(kind);
    },
    artifacts: {
      setStage: (stage: string | null, scope?: string) => {
        setStageCalls.push({ stage, scope });
      },
    } as never,
  });

  await runSubWorkflow([stage] as never, { ...fakeCtx }, depsWithLog, {} as never, {
    stageAttempts: {},
    _subWorkflowOf: "",
  });

  // The empty-string host is no host: the run says so, and the
  // counts are booked under the unscoped marker rather than under
  // the bare stage id, which is the collision the marker exists to
  // prevent.
  assert.ok(
    errlogged.length > 0,
    "an empty-string host is no host, and the run has to say so",
  );
  const captured = setStageCalls.find((s) => s.stage === "orphan");
  assert.ok(captured, `the stage's artifacts must be scoped: ${JSON.stringify(setStageCalls)}`);
  assert.equal(
    captured.scope,
    "unscoped",
    "the artifacts must carry the scope the row carries",
  );
});
