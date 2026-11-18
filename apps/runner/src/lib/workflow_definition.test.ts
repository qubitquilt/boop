// The definition gate and interpreter inputs (BOOP-533).
//
// The parity bar is the existing workflow suite, which runs unchanged.
// These tests cover the new surfaces: the bytes of the bundled
// definition, the digest gate's three cases, the machine-readable halt
// grammar, and the walk's rewind + exhausted-budget behavior.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { DEFAULT_WORKFLOW_DEFINITION_PATH } from "./config.ts";
import { definitionDigest, digestMatches } from "./definition.ts";
import {
  evaluateStageOutcome,
  evaluateWorkflowGoal,
  formatHaltReason,
  loadWorkflowDefinition,
  parseHaltReason,
  WORKFLOW_DEFINITION_PATH,
  type WorkflowHaltReason,
} from "./workflow_definition.ts";
import { PARITY_DEFINITION_YAML } from "./parity_definition.gen.ts";
import { REVIEW_SUB_STAGES, runSubWorkflow } from "./workflow.ts";
import { fakeCtx, recordingDeps } from "./workflow_test_helpers.ts";
import type { Ctx, Deps, Stage, State } from "../types.ts";
import type { StageFields } from "./definition.schema.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

function parityBytes(): string {
  return readFileSync(`${REPO_ROOT}workflows/pr-review.yaml`, "utf8");
}

/** A compiled stage stub: the registry entry the interpreter dispatches to. */
function stub(id: string, runOrder: string[]): Stage {
  return {
    id,
    statusStage: null,
    description: `the ${id} stage`,
    input: "none",
    output: `${id} result`,
    idempotent: true,
    retryable: true,
    failureMode: "forward",
    gate: async () => ({ ok: true }),
    run: async () => {
      runOrder.push(id);
    },
  };
}

/** A definition whose two stages ask one noul each. */
function twoStageDefinition(): StageFields {
  const criterion = {
    dimension: "context-readiness" as const,
    primitive: "noul" as const,
    question: "Did the stage finish?",
  };
  return {
    stages: [
      {
        id: "a",
        deliverable: "a-done",
        retry: { attempts: 2 },
        rewind_to: "frozen-inputs",
        outcome: [criterion],
      },
      {
        id: "b",
        deliverable: "b-done",
        retry: { attempts: 2 },
        rewind_to: "a",
        outcome: [criterion],
      },
    ],
  };
}

test("the bundled definition is the exact bytes of workflows/pr-review.yaml", () => {
  assert.equal(PARITY_DEFINITION_YAML, parityBytes());
});

test("the definition lists the 32 sub-stages in the compiled order", async () => {
  const loaded = await loadWorkflowDefinition();
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  assert.deepEqual(
    loaded.definition.stages.map((stage) => stage.id),
    REVIEW_SUB_STAGES.map((stage) => stage.id),
  );
  assert.equal(loaded.definition.stages.length, 32);
  assert.equal(loaded.source, "bundled");
  // The compiled retryable flag and the definition budget agree.
  loaded.definition.stages.forEach((stage, index) => {
    assert.equal(
      (stage.retry?.attempts ?? 3) > 1,
      REVIEW_SUB_STAGES[index]!.retryable,
      `${stage.id}: the definition budget must preserve the compiled retry flag`,
    );
  });
});

test("the digest gate: neither input is the bundled definition", async () => {
  const loaded = await loadWorkflowDefinition({
    readFile: async () => {
      const err = new Error("not found") as Error & { code: string };
      err.code = "ENOENT";
      throw err;
    },
  });
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  assert.equal(loaded.source, "bundled");
  assert.equal(loaded.digest, definitionDigest(PARITY_DEFINITION_YAML));
});

test("the digest gate: either input alone refuses to start", async () => {
  const bytes = await loadWorkflowDefinition({
    digest: definitionDigest("a definition\n"),
    readFile: async () => {
      const err = new Error("not found") as Error & { code: string };
      err.code = "ENOENT";
      throw err;
    },
  });
  assert.deepEqual(bytes, {
    ok: false,
    halt: { code: "definition_input_incomplete", missing: "bytes" },
  });

  const digest = await loadWorkflowDefinition({
    readFile: async () => "a definition\n",
  });
  assert.deepEqual(digest, {
    ok: false,
    halt: { code: "definition_input_incomplete", missing: "digest" },
  });
});

test("the digest gate: a mismatch names both digests and a match parses the bytes", async () => {
  const yaml = "workflow: gate-check\nversion: 1\nrunner_profile: review\n";
  const mismatch = await loadWorkflowDefinition({
    digest: "0".repeat(64),
    readFile: async () => yaml,
  });
  assert.equal(mismatch.ok, false);
  if (mismatch.ok) return;
  assert.equal(mismatch.halt.code, "definition_digest_mismatch");
  if (mismatch.halt.code !== "definition_digest_mismatch") return;
  assert.equal(mismatch.halt.actual, definitionDigest(yaml));
  assert.equal(mismatch.halt.expected, "0".repeat(64));

  const loaded = await loadWorkflowDefinition({
    digest: definitionDigest(PARITY_DEFINITION_YAML),
    readFile: async () => PARITY_DEFINITION_YAML,
  });
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  assert.equal(loaded.source, "file");
  assert.ok(digestMatches(PARITY_DEFINITION_YAML, loaded.digest));
});

test("the fixed path is a read-only mount under the runner config", () => {
  assert.equal(WORKFLOW_DEFINITION_PATH, DEFAULT_WORKFLOW_DEFINITION_PATH);
  assert.equal(WORKFLOW_DEFINITION_PATH, "/home/runner/.config/runner/workflow.yaml");
});

test("a halt reason round trips through the terminal status's wire shape", () => {
  const reasons: WorkflowHaltReason[] = [
    { code: "definition_digest_mismatch", expected: "a".repeat(64), actual: "b".repeat(64) },
    { code: "definition_input_incomplete", missing: "bytes" },
    { code: "definition_unreadable", path: WORKFLOW_DEFINITION_PATH },
    { code: "definition_invalid", detail: "stages.4.retry" },
    { code: "unknown_definition_stage", stage: "missing-stage" },
    { code: "retry_budget_exhausted", stage: "narrate", spent: 3, max: 3, checkpoint: "gather" },
  ];
  for (const reason of reasons) {
    const wire = formatHaltReason(reason);
    assert.match(wire, /^workflow_halt code=[a-z_]+ /);
    assert.deepEqual(parseHaltReason(wire), reason, wire);
  }
  assert.equal(
    formatHaltReason(reasons[5]!),
    "workflow_halt code=retry_budget_exhausted stage=narrate spent=3 max=3 checkpoint=gather",
  );
  assert.equal(parseHaltReason("narrate spent its retry budget"), null);
});

test("the outcome evaluator: deterministic first, Jev second", async () => {
  const stage = twoStageDefinition().stages[0]!;
  const ctx = { jobName: "boop-test", decisionModel: null } as unknown as Ctx;
  const deps = (decide?: Deps["decide"], env: Record<string, string> = {}) =>
    ({ log: () => {}, errlog: () => {}, env, decide }) as unknown as Deps;
  const facts = {
    stageId: "a",
    intent: "do the work",
    outcome: "a result",
    deterministicMet: true,
  };

  const off = await evaluateStageOutcome(stage, undefined, facts, ctx, deps(async () => {
    throw new Error("no call expected");
  }));
  assert.equal(off.met, true);
  assert.equal(off.verdicts[0]!.source, "deterministic");
  assert.equal(off.verdicts[0]!.threshold, 0.8);

  const armed = { BOOP_DECISION_WORKFLOW_OUTCOME: "1" };
  const no = await evaluateStageOutcome(
    stage,
    undefined,
    facts,
    ctx,
    deps(async () => ({
      answers: { outcome_0: { type: "noul", noul: 0.1 } },
      usage: { input_tokens: 1, output_tokens: 1 },
    }), armed),
  );
  assert.equal(no.met, false);
  assert.equal(no.verdicts[0]!.source, "jev");

  const yes = await evaluateStageOutcome(
    stage,
    undefined,
    { ...facts, deterministicMet: false },
    ctx,
    deps(async () => ({
      answers: { outcome_0: { type: "noul", noul: 0.95 } },
      usage: { input_tokens: 1, output_tokens: 1 },
    }), armed),
  );
  assert.equal(yes.met, true);
  assert.equal(yes.verdicts[0]!.source, "jev");
});

test("an unmet outcome rewinds and clears persisted passed markers", async () => {
  const runOrder: string[] = [];
  const deps = recordingDeps({
    // The compiled retry ceiling stays at its default; the
    // definition's `attempts: 2` is the budget the outcome spends.
    sleep: async () => {},
    env: {
      OPENROUTER_API_KEY: "test-key",
      BOOP_DECISION_WORKFLOW_OUTCOME: "1",
    },
    decide: async (req: { state: unknown }) => {
      const stageId = (req.state as { stage?: string }).stage;
      return {
        answers: {
          outcome_0: { type: "noul", noul: stageId === "b" ? 0.1 : 0.99 },
        },
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  const state: State = {
    passed: [],
    // A prior pod persisted both stages as passed. The macro retrigger
    // rebuilds them, so they still run, and the rewind must clear the
    // markers for the stages it repeats.
    sub: { sniff: ["a", "b"] },
    inheritedSub: { sniff: ["a", "b"] },
    _subWorkflowOf: "sniff",
    workflowDefinition: twoStageDefinition(),
  };
  const ctx = { ...fakeCtx, retriggerStage: "sniff", retriggerScope: null } as Ctx;
  await runSubWorkflow(
    [stub("a", runOrder), stub("b", runOrder)],
    ctx,
    deps as unknown as Deps,
    {},
    state,
  );

  // `b` failed its criterion, rewound to `a`, `a` passed again, and
  // `b` failed once more and spent its last attempt.
  assert.deepEqual(runOrder, ["a", "b", "a", "b"]);
  // Without the rewind callback the stale markers would read
  // ["a", "b", "a"]: only `a` survives, re-added by its second pass.
  assert.deepEqual(state.sub?.sniff, ["a"]);
  assert.deepEqual(state.haltReason, {
    code: "retry_budget_exhausted",
    stage: "b",
    spent: 2,
    max: 2,
    checkpoint: "a",
  });
  assert.equal(
    state.failureReason,
    "workflow_halt code=retry_budget_exhausted stage=b spent=2 max=2 checkpoint=a",
  );
  // The sub-workflow records the halt on state; the terminal POST is
  // the orchestrator's job (index.ts), not the walk's.
  assert.equal(state.parseFailed, true);
});

test("the definition owns stage order, not the compiled registry", async () => {
  const runOrder: string[] = [];
  const definition: StageFields = {
    stages: [
      { id: "b", deliverable: "b-done", retry: { attempts: 1 } },
      { id: "a", deliverable: "a-done", retry: { attempts: 1 } },
    ],
  };
  const deps = recordingDeps({ sleep: async () => {} });
  const state: State = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    workflowDefinition: definition,
  };
  // The registry is deliberately in the opposite order.
  await runSubWorkflow(
    [stub("a", runOrder), stub("b", runOrder)],
    { ...fakeCtx } as Ctx,
    deps as unknown as Deps,
    {},
    state,
  );
  assert.deepEqual(runOrder, ["b", "a"]);
});

test("a definition's numeric attempt count bounds ordinary stage failures", async () => {
  let runs = 0;
  const failing: Stage = {
    ...stub("a", []),
    run: async () => {
      runs += 1;
      throw new Error("boom");
    },
  };
  const deps = recordingDeps({ sleep: async () => {} });
  const definition: StageFields = {
    stages: [{ id: "a", deliverable: "a-done", retry: { attempts: 2, backoff: "none" } }],
  };
  const state: State = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    workflowDefinition: definition,
  };
  // The runner-wide ceiling is 3; the definition's 2 must win.
  await assert.rejects(
    runSubWorkflow([failing], { ...fakeCtx } as Ctx, deps as unknown as Deps, {}, state),
    /boom/,
  );
  assert.equal(runs, 2);
  assert.deepEqual(Object.values(state.stageAttempts ?? {}), [2]);
});

test("a definition's backoff curve is carried into the retry policy", async () => {
  for (const [backoff, expected] of [
    ["none", [0, 0]],
    ["exponential", [1000, 2000]],
  ] as const) {
    const sleeps: number[] = [];
    let runs = 0;
    const flaky: Stage = {
      ...stub("a", []),
      run: async () => {
        runs += 1;
        if (runs < 3) throw new Error("again");
      },
    };
    const deps = recordingDeps({
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });
    const definition: StageFields = {
      stages: [{ id: "a", deliverable: "a-done", retry: { attempts: 3, backoff } }],
    };
    const state: State = {
      passed: [],
      sub: {},
      _subWorkflowOf: "sniff",
      workflowDefinition: definition,
    };
    await runSubWorkflow(
      [flaky],
      { ...fakeCtx } as Ctx,
      deps as unknown as Deps,
      {},
      state,
    );
    assert.equal(runs, 3, `${backoff}: all three attempts run`);
    assert.deepEqual(sleeps, expected, `${backoff}: the declared curve is used`);
  }
});

test("the workflow goal is evaluated with the same deterministic/Jev backstop", async () => {
  const definition: StageFields = {
    goal: {
      threshold: 0.8,
      criteria: [
        {
          dimension: "ticket-completion",
          primitive: "noul",
          question: "Does the review deliver what the ticket asked for?",
        },
      ],
    },
    stages: [{ id: "a", deliverable: "a-done" }],
  };
  const ctx = { jobName: "boop-goal", decisionModel: null } as unknown as Ctx;
  const deps = (decide?: Deps["decide"], env: Record<string, string> = {}) =>
    ({ log: () => {}, errlog: () => {}, env, decide }) as unknown as Deps;

  const local = await evaluateWorkflowGoal(definition, ctx, deps());
  assert.equal(local.met, true, "every defined stage passed is the local verdict");
  assert.equal(local.verdicts[0]!.source, "deterministic");

  const armed = { BOOP_DECISION_WORKFLOW_OUTCOME: "1" };
  const unmet = await evaluateWorkflowGoal(
    definition,
    ctx,
    deps(
      async () => ({
        answers: { outcome_0: { type: "noul", noul: 0.1 } },
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      armed,
    ),
  );
  assert.equal(unmet.met, false);
  assert.equal(unmet.verdicts[0]!.dimension, "ticket-completion");
});

test("a workflow goal halt round trips through the terminal status", () => {
  const reason: WorkflowHaltReason = {
    code: "workflow_goal_unmet",
    dimension: "ticket-completion",
    met: 1,
    total: 2,
  };
  const wire = formatHaltReason(reason);
  assert.equal(
    wire,
    "workflow_halt code=workflow_goal_unmet dimension=ticket-completion met=1 total=2",
  );
  assert.deepEqual(parseHaltReason(wire), reason);
});

test("outcome retries wait the definition's declared backoff", async () => {
  for (const [backoff, expected] of [
    ["none", [0]],
    ["exponential", [1000]],
  ] as const) {
    const sleeps: number[] = [];
    let bCalls = 0;
    const decide = async (req: { state: unknown }) => {
      const stage = (req.state as { stage?: string }).stage;
      if (stage === "b") bCalls += 1;
      // `b`'s first criterion is unmet; every other judgment passes.
      const noul = stage === "b" && bCalls === 1 ? 0.1 : 0.99;
      return {
        answers: { outcome_0: { type: "noul", noul } },
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    };
    const deps = recordingDeps({
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      env: {
        OPENROUTER_API_KEY: "test-key",
        BOOP_DECISION_WORKFLOW_OUTCOME: "1",
      },
      decide,
    });
    const criterion = {
      dimension: "context-readiness" as const,
      primitive: "noul" as const,
      question: "Did the stage finish?",
    };
    const definition: StageFields = {
      stages: [
        {
          id: "a",
          deliverable: "a-done",
          retry: { attempts: 3, backoff: "none" },
          outcome: [criterion],
        },
        {
          id: "b",
          deliverable: "b-done",
          retry: { attempts: 3, backoff },
          rewind_to: "a",
          outcome: [criterion],
        },
      ],
    };
    const state: State = {
      passed: [],
      sub: {},
      _subWorkflowOf: "sniff",
      workflowDefinition: definition,
    };
    await runSubWorkflow(
      [stub("a", []), stub("b", [])],
      { ...fakeCtx } as Ctx,
      deps as unknown as Deps,
      {},
      state,
    );
    assert.deepEqual(sleeps, expected, `${backoff}: outcome retry waits the declared curve`);
    assert.equal(bCalls, 2, `${backoff}: the retried judgment actually ran`);
    assert.equal(state.haltReason, undefined, `${backoff}: the retry succeeds`);
  }
});

test("an unmet outcome is not marked passed during the backoff wait", async () => {
  let state: State | undefined;
  let markersAtSleep: string[] | undefined;
  const deps = recordingDeps({
    sleep: async () => {
      // This is the state snapshot spendAttempt just persisted. A pod
      // dying here must not resume with `a` marked passed.
      markersAtSleep = [...(state?.sub?.sniff ?? [])];
    },
    env: {
      OPENROUTER_API_KEY: "test-key",
      BOOP_DECISION_WORKFLOW_OUTCOME: "1",
    },
    decide: async () => ({
      answers: { outcome_0: { type: "noul", noul: 0.1 } },
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const criterion = {
    dimension: "context-readiness" as const,
    primitive: "noul" as const,
    question: "Did the stage finish?",
  };
  const definition: StageFields = {
    stages: [
      {
        id: "a",
        deliverable: "a-done",
        retry: { attempts: 2, backoff: "exponential" },
        rewind_to: "frozen-inputs",
        outcome: [criterion],
      },
    ],
  };
  state = {
    passed: [],
    sub: { sniff: [] },
    _subWorkflowOf: "sniff",
    workflowDefinition: definition,
  };
  await runSubWorkflow(
    [stub("a", [])],
    { ...fakeCtx } as Ctx,
    deps as unknown as Deps,
    {},
    state,
  );
  assert.ok(markersAtSleep, "the backoff was awaited");
  assert.equal(markersAtSleep.includes("a"), false);
  assert.equal(state.sub?.sniff?.includes("a"), false);
});
