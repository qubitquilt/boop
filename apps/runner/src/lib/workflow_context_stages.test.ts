// The plan stage's own fail-open condition (BOOP-1378).
//
// The plan stage is where the review decides whether it has a plan at
// all. A tenant whose tier buys no concern bundle has no plan to
// build: every contract would carry an empty primary bundle, and the
// packets would ask the generic question instead of a concern's — a
// review of the change with no concern behind it.
//
// The stage records the fail-open record, the dispatch stage runs the
// skill dispatch instead, and the summary says the fallback ran. That
// machinery is #1377's; what this ticket adds is the condition, so
// these tests sit beside the module that owns the wiring.
//
// The bundle menu is module state (the registry binds it at boot), so
// every test unbinds it: one test's menu must never reach the next.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

import { REVIEW_SUB_STAGES } from "./workflow.ts";
import { configureResolvedBundles } from "./experts/registry.ts";
import { reviewDispatchSubStage } from "./workflow_dispatch_stages.ts";
import { summaryStage } from "./workflow_macro_stages.ts";
import { createReadCoverage } from "./reading_coverage.ts";
import {
  fakeOctokit,
  PLAN_ASSIGNMENT,
  PLAN_CARD,
  planPathCtx,
  planPathDeps,
} from "./workflow_test_helpers.ts";
import type { State } from "../types.ts";

afterEach(() => {
  configureResolvedBundles(null);
});

// A packet set whose bundle list is empty: the tenant's tier buys no
// concern bundle, so the runner has nothing to assign.
const EMPTY_MENU = JSON.stringify({
  tenant_id: "acme",
  plan: "solo",
  quota: 3,
  bundles: [],
  always_on: [],
});

function planStage() {
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "plan");
  assert.ok(stage, "the review workflow has a plan stage");
  return stage;
}

function scopedCtx() {
  return planPathCtx({
    scope: {
      range: "main...head",
      changedFiles: ["src/billing.ts"],
      crossChecked: false,
    },
  });
}

test("a tenant with no eligible concern bundle records the fallback instead of a plan", async () => {
  configureResolvedBundles(EMPTY_MENU);
  const state: State = {
    providerApiKey: "fake",
    contractCards: [PLAN_CARD],
    contractAssignments: [PLAN_ASSIGNMENT],
  };

  await planStage().run(
    scopedCtx(),
    planPathDeps() as never,
    {} as never,
    state,
  );

  assert.equal(state.plan, undefined, "no plan was produced");
  assert.ok(state.planFallback, "the run recorded why the plan was not produced");
  // The stage vocabulary names the step that could not produce a
  // plan. The assignment is that step: with no eligible bundle there
  // is nothing to assign, whatever the partition would have built.
  assert.equal(state.planFallback!.stage, "assignment");
  assert.equal(
    state.planFallback!.reason,
    "the tenant has no eligible concern bundle",
  );
});

test("the fallback path runs the skill dispatch, and the packets do not", async () => {
  configureResolvedBundles(EMPTY_MENU);
  let expertsPicked = 0;
  let packetsRan = 0;
  const deps = planPathDeps();
  const state: State = {
    providerApiKey: "fake",
    contractCards: [PLAN_CARD],
    contractAssignments: [PLAN_ASSIGNMENT],
  };

  await planStage().run(scopedCtx(), deps as never, {} as never, state);
  await reviewDispatchSubStage(
    planPathCtx(),
    deps as never,
    {
      pickExperts: () => {
        expertsPicked += 1;
        return ["regression-hunter"];
      },
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
      runPackets: async () => {
        packetsRan += 1;
        return {
          packets: [],
          findings: [],
          failed: [],
          telemetry: [],
        };
      },
    } as never,
    state,
  );

  assert.equal(packetsRan, 0, "the packets never ran without a plan");
  assert.equal(expertsPicked, 1, "the fallback skill dispatch ran instead");
  // The routing was guessed, so the run reads as degraded: a fallback
  // review never reads as a planned one.
  assert.equal(state.classifierDegraded, true);
});

test("the summary says the fallback ran and why", async () => {
  configureResolvedBundles(EMPTY_MENU);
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
      stage: "assignment",
      reason: "the tenant has no eligible concern bundle",
    },
  };

  await summaryStage(planPathCtx(), deps as never, {} as never, state);

  assert.match(
    state.review!.summary,
    /Review plan fallback/,
    "the posted summary states that the fallback ran",
  );
  assert.match(
    state.review!.summary,
    /no eligible concern bundle/,
    "the posted summary states why",
  );
});

test("an eligible bundle keeps the plan on its path", async () => {
  configureResolvedBundles(
    JSON.stringify({
      tenant_id: "acme",
      plan: "solo",
      quota: 3,
      bundles: [{ name: "performance", eligible_skills: ["performance-lens"] }],
      always_on: [],
    }),
  );
  const state: State = {
    providerApiKey: "fake",
    contractCards: [PLAN_CARD],
    contractAssignments: [PLAN_ASSIGNMENT],
  };

  await planStage().run(
    scopedCtx(),
    planPathDeps() as never,
    {} as never,
    state,
  );

  assert.ok(state.plan, "the plan stage wrote a plan");
  assert.equal(state.planFallback, undefined, "a produced plan records no fallback");
  assert.deepEqual(state.plan.packets[0]!.bundles, ["performance"]);
});

test("the dispatch stage records units on the coverage tracker", async () => {
  configureResolvedBundles(
    JSON.stringify({
      tenant_id: "acme",
      plan: "solo",
      quota: 3,
      bundles: [{ name: "performance", eligible_skills: ["performance-lens"] }],
      always_on: [],
    }),
  );
  const state: State = {
    providerApiKey: "fake",
    contractCards: [PLAN_CARD],
    contractAssignments: [PLAN_ASSIGNMENT],
    readCoverage: createReadCoverage(),
  };

  await planStage().run(
    scopedCtx(),
    planPathDeps() as never,
    {} as never,
    state,
  );

  await reviewDispatchSubStage(
    planPathCtx(),
    planPathDeps() as never,
    {} as never,
    state,
  );

  assert.ok(
    state.readCoverage,
    "the coverage tracker is present",
  );
  assert.equal(
    state.readCoverage!.units.size,
    1,
    "the dispatch recorded the plan's one packet as a unit",
  );
  const unit = state.readCoverage!.units.get("0");
  assert.ok(unit, "the unit at index 0 was recorded");
  assert.equal(unit!.bundle, "performance", "the unit carries the concern bundle");
  assert.equal(unit!.owned.length, 1, "the unit owns its changed range");
});
