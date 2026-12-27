// The contract-centered review on the run's path (BOOP-1377).
//
// The review is a plan now: the survey names the contracts the change
// touches, the assignment picks a concern bundle per contract, the plan
// gives every changed range to exactly one packet, the packets answer
// their own questions, and the orchestrator adjudicates the answers.
//
// Two things are pinned here. The first is the pipeline: the five
// stages run in that order, and the packets' answers are what reach
// the review. The second is the fail-open path: a plan that cannot be
// produced falls back to the chunk partition and the skill dispatch,
// the run is never blocked by the plan, and the summary says the
// fallback ran.

import { test } from "node:test";
import assert from "node:assert/strict";

import { REVIEW_SUB_STAGES, runSubWorkflow } from "./workflow.ts";
import { packetDispatchSubStage } from "./workflow_dispatch_stages.ts";
import {
  definitionStage,
  loadWorkflowDefinition,
} from "./workflow_definition.ts";
import {
  fakeOctokit,
  PLAN_ASSIGNMENT,
  PLAN_CARD,
  planPathCtx,
  planPathDeps,
  planPathOverrides,
  recordingDeps,
} from "./workflow_test_helpers.ts";
import type { Ctx, Deps, State } from "../types.ts";

test("the review runs the survey, the assignment, the plan, the packets and the orchestrator, in that order", async () => {
  const order: string[] = [];
  const deps = planPathDeps();
  const state: State = { providerApiKey: "fake" };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    planPathCtx(),
    deps,
    {
      ...planPathOverrides(),
      runContractSurvey: async () => {
        order.push("survey");
        return { cards: [PLAN_CARD], telemetry: null, rejected: [] };
      },
      runBundleAssignment: async () => {
        order.push("assignment");
        return { assignments: [PLAN_ASSIGNMENT], degraded: false };
      },
      runPackets: async () => {
        order.push("packets");
        return planPathOverrides().runPackets();
      },
      runAnswerOrchestrator: async () => {
        order.push("orchestrator");
        return {
          findings: [],
          inline: [],
          summary: [],
          dropped: [],
          decisions: [],
          followUps: [],
          completeness: [],
          uncoveredContracts: [],
          degraded: false,
          telemetry: null,
        };
      },
      narrate: async () => ({
        summary: "## TL;DR\nstub",
        inlineComments: [],
        confidence: "medium",
        telemetry: null,
      }),
    } as never,
    state,
  );

  // The five stages ran, in the order the epic settled.
  assert.deepEqual(
    order,
    ["survey", "assignment", "packets", "orchestrator"],
    "the survey, the assignment, the packets and the orchestrator run in that order",
  );
  // The plan was built between the assignment and the packets.
  assert.ok(state.plan, "the review produced a plan");
  assert.equal(state.plan.packets.length, 1);
  assert.deepEqual(state.plan.packets[0]!.bundles, ["performance"]);
  assert.deepEqual(state.plan.packets[0]!.contracts, [PLAN_CARD.contract]);
});

test("the plan gives every changed range to exactly one packet", async () => {
  const deps = planPathDeps();
  const state: State = {
    providerApiKey: "fake",
    contractCards: [PLAN_CARD],
    contractAssignments: [PLAN_ASSIGNMENT],
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "plan")!;
  await stage.run(planPathCtx({ scope: { range: "main...head", changedFiles: ["src/billing.ts"], crossChecked: false } }), deps as never, {} as never, state);

  assert.ok(state.plan, "the plan stage wrote a plan");
  // Set equality over the changed ranges: every range is in exactly
  // one packet, and the count says so.
  assert.equal(state.plan.coverage.complete, true);
  assert.equal(state.plan.coverage.changedRanges, 1);
  assert.equal(state.plan.coverage.assignedRanges, 1);
  assert.equal(state.plan.packets.length, 1);
  assert.equal(state.plan.packets[0]!.ranges.length, 1);
  assert.equal(state.planFallback, undefined, "a produced plan records no fallback");
});

test("a plan that cannot be produced falls back to the chunk partition and the skill dispatch", async () => {
  let expertsPicked = 0;
  let packetsRan = 0;
  const deps = planPathDeps();
  const state: State = { providerApiKey: "fake" };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    planPathCtx(),
    deps,
    {
      // The survey names no contract: there is nothing to plan.
      runContractSurvey: async () => ({ cards: [], telemetry: null, rejected: [] }),
      pickExperts: () => {
        expertsPicked += 1;
        return ["regression-hunter"];
      },
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
      runPackets: async () => {
        packetsRan += 1;
        return planPathOverrides().runPackets();
      },
      narrate: async () => ({
        summary: "## TL;DR\nstub",
        inlineComments: [],
        confidence: "medium",
        telemetry: null,
      }),
    } as never,
    state,
  );

  assert.equal(state.plan, undefined, "no plan was produced");
  assert.ok(state.planFallback, "the run recorded why the plan was not produced");
  assert.equal(state.planFallback!.stage, "survey");
  assert.equal(packetsRan, 0, "the packets never ran without a plan");
  assert.equal(expertsPicked, 1, "the fallback skill dispatch ran instead");
  // The run was not blocked by the plan: the review still posted.
  assert.ok(state.review, "the run produced a review");
});

test("the summary says the fallback ran", async () => {
  const deps = planPathDeps();
  const state: State = {
    providerApiKey: "fake",
    octokit: fakeOctokit() as unknown as State["octokit"],
    review: {
      summary: "## TL;DR\nA review.",
      inlineComments: [],
      confidence: "medium",
      telemetry: null,
    },
    planFallback: {
      stage: "survey",
      reason: "the survey named no contract card",
    },
  };
  const summaryStage = (await import("./workflow_macro_stages.ts")).summaryStage;
  await summaryStage(planPathCtx(), deps as never, {} as never, state);
  assert.match(
    state.review!.summary,
    /Review plan fallback/,
    "the posted summary states that the fallback ran",
  );
  assert.match(state.review!.summary, /the survey named no contract card/);
});

test("the plan stage's outcome criterion names the coverage the stage produced", async () => {
  const loaded = await loadWorkflowDefinition();
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  const stage = definitionStage(loaded.definition, "plan");
  assert.ok(stage, "the definition has a plan stage");
  assert.equal(stage!.outcome!.length, 1);
  const criterion = stage!.outcome![0]!;
  assert.equal(criterion.dimension, "review-coverage");
  assert.match(
    criterion.question,
    /every changed range/i,
    "the criterion names the coverage the plan produced",
  );

  // The outcome the decision reads names the same coverage: the two
  // counts and the verdict.
  let captured: { state?: { outcome?: string } } | null = null;
  const deps = planPathDeps({
    env: { OPENROUTER_API_KEY: "test-key", BOOP_DECISION_STAGE_VERDICT: "1" },
    decide: async (req: { state?: unknown }) => {
      captured = req as { state?: { outcome?: string } };
      return { answers: {}, usage: { input_tokens: 0, output_tokens: 0 } };
    },
  });
  const state: State = {
    providerApiKey: "fake",
    contractCards: [PLAN_CARD],
    contractAssignments: [PLAN_ASSIGNMENT],
  };
  const planStage = REVIEW_SUB_STAGES.find((s) => s.id === "plan")!;
  await planStage.run(
    planPathCtx({ scope: { range: "main...head", changedFiles: ["src/billing.ts"], crossChecked: false } }),
    deps as never,
    {} as never,
    state,
  );
  const { recordStageVerdict } = await import("./workflow_status.ts");
  await recordStageVerdict(
    planStage,
    planPathCtx(),
    deps as never,
    state,
    "sniff",
  );
  assert.ok(captured, "the stage verdict decision was asked");
  const outcome = captured!.state?.outcome ?? "";
  assert.match(outcome, /1 of 1 changed range/, `the outcome names the coverage: ${outcome}`);
  assert.match(outcome, /1 packet/, `the outcome names the packets: ${outcome}`);
});

test("an empty packet plan is not a clean pass (BOOP-167)", async () => {
  // A plan with no packet dispatches nobody, and the packet dispatch
  // returns an empty result for it. Left alone, the narrate placeholder
  // reads that as a clean approval; the dispatch records the reason.
  const deps = recordingDeps();
  const state: State = {};
  const plan = {
    packets: [],
    coverage: {
      changedRanges: 0,
      assignedRanges: 0,
      deletedRanges: 0,
      assignedDeletedRanges: 0,
      complete: true,
    },
    ownership: [],
    ceiling: null,
    ceilingExceeded: false,
  };
  const result = await packetDispatchSubStage(
    {} as never,
    deps as never,
    {} as never,
    state,
    plan as never,
  );
  assert.equal(state.failedExperts?.length, 1, "the empty plan is recorded as failed");
  assert.equal(result.failed.length, 1, "the dispatch result carries the failure");
  const log = deps.calls.errlog.find((c) => /carries no packet/.test(c.msg));
  assert.ok(log, "the dispatch logs why the panel was empty");
});
