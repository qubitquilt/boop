// Tests for the concern-bundle assignment (BOOP-1372).
//
// The assignment asks the Decisions API which concern bundle each
// contract the survey named is reviewed under. These tests pin the
// behavior the ticket owes:
//
//   1. One request asks one choice question per contract, over the
//      bundle catalog.
//   2. The always-on bundle for a contract's kind is always in the
//      assignment, whatever the answer says.
//   3. A failed request, a missing answer, and an answer naming an
//      unknown bundle all yield a usable assignment.
//   4. The stage puts the assignments on the run's state.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  NOT_APPLICABLE,
  alwaysOnAssignment,
  buildAssignmentQuestions,
  buildAssignmentState,
  criteriaForKind,
  readAssignmentAnswer,
  runBundleAssignment,
} from "./bundle_assignment.ts";
import { assignmentSubStage } from "./workflow_context_stages.ts";
import {
  alwaysOnBundlesForContractKind,
  bundlesForContractKind,
  BUNDLES,
  BUNDLE_NAMES,
} from "./experts/registry.ts";
import { CONTRACT_KINDS } from "./experts/bundle_index.gen.ts";
import type {
  ContractCard,
  Ctx,
  Deps,
  State,
} from "../types.ts";

function card(over: Partial<ContractCard> = {}): ContractCard {
  return {
    contract: "the dispatch pipeline",
    kind: "api",
    files: ["apps/runner/src/lib/workflow.ts"],
    callers: ["apps/runner/src/index.ts::runStages"],
    workflow: "review dispatch",
    change: "the dispatch reads the plan instead of the flat menu",
    ranges: [{ path: "apps/runner/src/lib/workflow.ts", start: 11, end: 15 }],
    ...over,
  };
}

// An api contract: its always-on bundle is `maintainability`.
const API_CARD = card();

// A docs contract: its always-on bundle is `documentation`, and
// `documentation` is the only bundle that applies to the kind.
const DOCS_CARD = card({
  contract: "the runner guide",
  kind: "docs",
  files: ["docs/runner.md"],
  callers: [],
  workflow: "documentation",
  change: "the guide names the new stage",
});

// An ops contract: the catalog marks no bundle always-on for the
// kind, so the model is the only source of a concern.
const OPS_CARD = card({
  contract: "the job template",
  kind: "ops",
  files: ["apps/k8s/base/deployment.yaml"],
  callers: [],
  workflow: "deployment",
  change: "the template gained an env var",
});

const baseCtx = {
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: 42,
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
  prBaseRef: "main",
  previousHeadSha: null,
  reviewNumber: 1,
  jobName: "boop-42",
  openrouterModel: "test-model",
};

type Captured = {
  questions?: Record<string, { type: string; instructions?: string; criteria?: Record<string, string> }>;
  state?: unknown;
};

function makeDeps(over: Record<string, unknown> = {}) {
  return {
    env: { OPENROUTER_API_KEY: "sk-test" },
    log: () => {},
    errlog: () => {},
    ...over,
  };
}

// A served answer, in the shape the Decisions client parses.
function served(answers: Record<string, unknown>) {
  return {
    answers,
    model: "typesafe/jev-1.13-20260917",
    provider: "TypeSafe",
    usage: { input_tokens: 476, output_tokens: 70, cost: 0.00002 },
  };
}

function choice(value: string, confidence = 0.9) {
  return { type: "choice", choice: value, confidence, probabilities: { [value]: confidence } };
}

// --- the question --------------------------------------------------------

test("one request asks one choice question per contract, over the bundle catalog", async () => {
  const captured: Captured = {};
  const deps = makeDeps({
    decide: async (req: { questions: Captured["questions"]; state: unknown }) => {
      captured.questions = req.questions;
      captured.state = req.state;
      return served({
        contract_0: choice("failure"),
        contract_1: choice("documentation"),
      });
    },
  });
  await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [API_CARD, DOCS_CARD],
  );
  const questions = captured.questions ?? {};
  assert.deepEqual(Object.keys(questions), ["contract_0", "contract_1"]);
  for (const question of Object.values(questions)) {
    assert.equal(question.type, "choice");
  }
  // The criteria of a contract's question are the bundles that apply
  // to its kind, plus the not-applicable option.
  const apiCriteria = questions["contract_0"]!.criteria ?? {};
  assert.deepEqual(
    Object.keys(apiCriteria).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [...bundlesForContractKind("api"), NOT_APPLICABLE].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  assert.ok(apiCriteria[NOT_APPLICABLE], "the not-applicable option must be offered");
  const docsCriteria = questions["contract_1"]!.criteria ?? {};
  assert.deepEqual(
    Object.keys(docsCriteria).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [...bundlesForContractKind("docs"), NOT_APPLICABLE].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  // Every question names the contract it asks about: one request,
  // one question per contract, one shared state.
  assert.match(questions["contract_0"]!.instructions ?? "", /the dispatch pipeline/);
  assert.match(questions["contract_1"]!.instructions ?? "", /the runner guide/);
  const state = captured.state as { contracts: Array<{ contract: string }> };
  assert.equal(state.contracts.length, 2);
  assert.deepEqual(
    state.contracts.map((c) => c.contract),
    ["the dispatch pipeline", "the runner guide"],
  );
});

test("the criteria of a question are the bundles that apply to the contract's kind", () => {
  // A bundle that cannot apply to the kind is not offered: the
  // criteria are the set of picks the runner can honour.
  const api = criteriaForKind("api");
  assert.ok(api["maintainability"], "the always-on bundle is an applicable bundle");
  assert.ok(api["interface"], "interface applies to api contracts");
  assert.equal(api["documentation"], undefined, "documentation applies to docs contracts only");
  const docs = criteriaForKind("docs");
  assert.deepEqual(Object.keys(docs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [NOT_APPLICABLE, "documentation"].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  const ops = criteriaForKind("ops");
  assert.deepEqual(
    Object.keys(ops).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [...bundlesForContractKind("ops"), NOT_APPLICABLE].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );
});

test("every offered criterion reads back as the selected bundle", () => {
  // Every kind, not only the ones with a fixture above: `behavior`
  // and `data` carry the widest menus and appear in no other test. A
  // reader-side narrowing would degrade every answer for them with
  // nothing failing, so each kind's own criteria are read back here.
  for (const kind of CONTRACT_KINDS) {
    const offered = Object.keys(criteriaForKind(kind));
    assert.ok(
      offered.includes(NOT_APPLICABLE),
      `${kind} must offer the not-applicable option`,
    );
    for (const key of offered) {
      const reading = readAssignmentAnswer(
        { type: "choice", choice: key, confidence: 0.9 },
        offered,
        {},
      );
      if (key === NOT_APPLICABLE) {
        assert.equal(reading.selected, null);
        assert.equal(reading.degraded, false, `${kind} degraded on ${key}`);
        continue;
      }
      assert.equal(
        reading.selected,
        key,
        `${kind} offered ${key}, which the reader did not honour`,
      );
      assert.equal(reading.degraded, false, `${kind} degraded on ${key}`);
    }
  }
});

test("the not-applicable option is not a bundle name", () => {
  // The option and the catalog share one criteria map, so a bundle
  // named like the option would shadow it.
  assert.equal(BUNDLES[NOT_APPLICABLE], undefined);
  assert.equal(BUNDLE_NAMES.includes(NOT_APPLICABLE), false);
});

test("the state carries the contracts without their line ranges", () => {
  const state = buildAssignmentState([API_CARD]);
  assert.deepEqual(state.contracts[0], {
    contract: "the dispatch pipeline",
    kind: "api",
    files: ["apps/runner/src/lib/workflow.ts"],
    callers: ["apps/runner/src/index.ts::runStages"],
    workflow: "review dispatch",
    change: "the dispatch reads the plan instead of the flat menu",
  });
  // The ranges belong to the packet the partition builds.
  assert.equal("ranges" in state.contracts[0]!, false);
});

test("every contract gets a question, keyed to its own card", () => {
  const questions = buildAssignmentQuestions([API_CARD, DOCS_CARD, OPS_CARD]);
  assert.deepEqual(Object.keys(questions), ["contract_0", "contract_1", "contract_2"]);
  assert.match(questions["contract_2"]!.instructions ?? "", /"ops"/);
});

// --- the always-on bundle ------------------------------------------------

test("the always-on bundle for a contract's kind is always in the assignment", async () => {
  const deps = makeDeps({
    decide: async () =>
      served({
        contract_0: choice("failure"),
        contract_1: choice("documentation"),
        contract_2: choice("boundaries"),
      }),
  });
  const result = await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [API_CARD, DOCS_CARD, OPS_CARD],
  );
  assert.equal(result.assignments.length, 3);
  // The api contract carries the bundle the model named first, then
  // its always-on bundle (BOOP-1394).
  assert.deepEqual(result.assignments[0]!.bundles, ["failure", "maintainability"]);
  assert.equal(result.assignments[0]!.selected, "failure");
  // The docs contract carries its always-on bundle, which is also the
  // only bundle that applies to the kind.
  assert.deepEqual(result.assignments[1]!.bundles, ["documentation"]);
  // The ops contract has no always-on bundle: the model is the only
  // source of a concern.
  assert.deepEqual(result.assignments[2]!.bundles, ["boundaries"]);
  assert.equal(result.degraded, false);
});

test("the model's answer does not duplicate the always-on bundle", async () => {
  // The api contract's always-on bundle IS `maintainability`, and the
  // model named it. The assignment carries it once.
  const deps = makeDeps({
    decide: async () => served({ contract_0: choice("maintainability") }),
  });
  const result = await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [API_CARD],
  );
  assert.deepEqual(result.assignments[0]!.bundles, ["maintainability"]);
  assert.equal(result.assignments[0]!.selected, "maintainability");
  assert.equal(result.degraded, false);
});

test("the not-applicable answer adds no bundle, and the always-on bundle stands", async () => {
  // The not-applicable answer is a legitimate outcome, not an error:
  // the contract carries no concern of its own, and the concern the
  // catalog marked mandatory still applies.
  const deps = makeDeps({
    decide: async () =>
      served({
        contract_0: choice(NOT_APPLICABLE),
        contract_1: choice(NOT_APPLICABLE),
      }),
  });
  const result = await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [API_CARD, OPS_CARD],
  );
  assert.deepEqual(result.assignments[0]!.bundles, ["maintainability"]);
  assert.equal(result.assignments[0]!.selected, null);
  assert.equal(result.assignments[0]!.degraded, false);
  // An ops contract has no always-on bundle, so "no concern of its
  // own" leaves it with none.
  assert.deepEqual(result.assignments[1]!.bundles, []);
  assert.equal(result.assignments[1]!.degraded, false);
  assert.equal(result.degraded, false);
});

test("an answer below the policy threshold leaves the always-on bundle standing", async () => {
  const deps = makeDeps({
    decide: async () => served({ contract_0: choice("failure", 0.2) }),
  });
  const result = await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [API_CARD],
  );
  assert.deepEqual(result.assignments[0]!.bundles, ["maintainability"]);
  assert.equal(result.assignments[0]!.selected, null);
  assert.equal(result.assignments[0]!.degraded, true);
  assert.equal(result.degraded, true);
});

// --- the failure paths ---------------------------------------------------

test("a failed request yields a usable assignment", async () => {
  const deps = makeDeps({
    decide: async () => {
      throw new Error("decisions: HTTP 500");
    },
  });
  const result = await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [API_CARD, OPS_CARD],
  );
  assert.equal(result.assignments.length, 2);
  assert.deepEqual(result.assignments[0]!.bundles, ["maintainability"]);
  assert.deepEqual(result.assignments[1]!.bundles, []);
  assert.equal(result.degraded, true);
  for (const assignment of result.assignments) {
    assert.equal(assignment.degraded, true);
    assert.equal(assignment.selected, null);
  }
});

test("a missing answer yields a usable assignment", async () => {
  // The request came back without an answer for this contract. The
  // contracts around it keep theirs.
  const deps = makeDeps({
    decide: async () => served({ contract_1: choice("documentation") }),
  });
  const result = await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [API_CARD, DOCS_CARD],
  );
  assert.deepEqual(result.assignments[0]!.bundles, ["maintainability"]);
  assert.equal(result.assignments[0]!.degraded, true);
  assert.deepEqual(result.assignments[1]!.bundles, ["documentation"]);
  assert.equal(result.assignments[1]!.degraded, false);
});

test("an answer that names an unknown bundle yields a usable assignment", async () => {
  const deps = makeDeps({
    decide: async () => served({ contract_0: choice("performance-review") }),
  });
  const result = await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [API_CARD],
  );
  assert.deepEqual(result.assignments[0]!.bundles, ["maintainability"]);
  assert.equal(result.assignments[0]!.selected, null);
  assert.equal(result.assignments[0]!.degraded, true);
  assert.equal(result.degraded, true);
});

test("an answer that names a bundle which does not apply to the kind yields a usable assignment", async () => {
  // `interface` is a real bundle, but it applies to api contracts
  // only. An ops contract cannot be reviewed under it.
  const deps = makeDeps({
    decide: async () => served({ contract_0: choice("interface") }),
  });
  const result = await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [OPS_CARD],
  );
  assert.deepEqual(result.assignments[0]!.bundles, []);
  assert.equal(result.assignments[0]!.degraded, true);
});

test("every failure path leaves the same always-on assignment", async () => {
  // `alwaysOnAssignment` and `assign(card, null, true)` reach the
  // same degraded outcome by two routes. Each failure path is held to
  // that one value here, so a change to either route fails this test
  // rather than only the tests an author remembered to update.
  const cards = [API_CARD, DOCS_CARD, OPS_CARD];
  const cases: Array<{ name: string; deps: Record<string, unknown> }> = [
    {
      name: "the decision is off",
      deps: makeDeps({
        env: { OPENROUTER_API_KEY: "sk-test", BOOP_DECISIONS_ENABLED: "0" },
      }),
    },
    {
      name: "the request failed",
      deps: makeDeps({
        decide: async () => {
          throw new Error("decisions: HTTP 500");
        },
      }),
    },
    {
      name: "the answer is missing",
      deps: makeDeps({ decide: async () => served({}) }),
    },
    {
      name: "the answer is of the wrong type",
      deps: makeDeps({
        decide: async () =>
          served({
            contract_0: { type: "noul", noul: 0.9 },
            contract_1: { type: "noul", noul: 0.9 },
            contract_2: { type: "noul", noul: 0.9 },
          }),
      }),
    },
    {
      name: "the answer is below the threshold",
      deps: makeDeps({
        decide: async () =>
          served({
            contract_0: choice("failure", 0.2),
            contract_1: choice("documentation", 0.2),
            contract_2: choice("boundaries", 0.2),
          }),
      }),
    },
    {
      name: "the answer names an unknown bundle",
      deps: makeDeps({
        decide: async () =>
          served({
            contract_0: choice("performance-review"),
            contract_1: choice("performance-review"),
            contract_2: choice("performance-review"),
          }),
      }),
    },
    {
      name: "the answer names a bundle the contract was not offered",
      deps: makeDeps({
        decide: async () =>
          served({
            contract_0: choice("documentation"),
            contract_1: choice("failure"),
            contract_2: choice("interface"),
          }),
      }),
    },
  ];
  for (const testCase of cases) {
    const result = await runBundleAssignment(
      baseCtx as unknown as Ctx,
      testCase.deps as unknown as Deps,
      cards,
    );
    assert.deepEqual(
      result.assignments,
      alwaysOnAssignment(cards),
      testCase.name,
    );
    assert.equal(result.degraded, true, testCase.name);
  }
});

test("the decision being off issues no request and leaves the always-on bundles standing", async () => {
  let called = 0;
  const deps = makeDeps({
    env: { OPENROUTER_API_KEY: "sk-test", BOOP_DECISIONS_ENABLED: "0" },
    decide: async () => {
      called += 1;
      return served({});
    },
  });
  const result = await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [API_CARD],
  );
  assert.equal(called, 0);
  assert.deepEqual(result.assignments[0]!.bundles, ["maintainability"]);
  assert.equal(result.degraded, true);
});

test("an empty card set asks nothing", async () => {
  let called = 0;
  const deps = makeDeps({
    decide: async () => {
      called += 1;
      return served({});
    },
  });
  const result = await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [],
  );
  assert.equal(called, 0);
  assert.deepEqual(result.assignments, []);
});

test("a served assignment records one decisions:bundle_assignment lens row", async () => {
  const rows: import("../types.ts").LensTelemetry[] = [];
  const deps = makeDeps({
    decideLensTelemetry: rows,
    decide: async () => served({ contract_0: choice("failure") }),
  });
  await runBundleAssignment(
    baseCtx as unknown as Ctx,
    deps as unknown as Deps,
    [API_CARD],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.lens, "decisions:bundle_assignment");
  assert.equal(rows[0]!.costUsd, 0.00002);
});

// --- the pieces ----------------------------------------------------------

test("the fallback assignment is the always-on bundle for every contract", () => {
  const assignments = alwaysOnAssignment([API_CARD, DOCS_CARD, OPS_CARD]);
  assert.deepEqual(assignments[0]!.bundles, alwaysOnBundlesForContractKind("api"));
  assert.deepEqual(assignments[1]!.bundles, alwaysOnBundlesForContractKind("docs"));
  assert.deepEqual(assignments[2]!.bundles, []);
  for (const assignment of assignments) {
    assert.equal(assignment.degraded, true);
    assert.equal(assignment.selected, null);
  }
});

test("an answer with no probability is not a usable signal", () => {
  // The policy's rule: an answer with no readable probability does
  // not clear the threshold, so it contributes nothing.
  const reading = readAssignmentAnswer(
    { type: "choice", choice: "failure" },
    Object.keys(criteriaForKind("api")),
    {},
  );
  assert.equal(reading.selected, null);
  assert.equal(reading.degraded, true);
});

test("an answer of the wrong type is reported as the wrong type", () => {
  // The model did answer; the answer was not a choice. The run log
  // must not claim the request carried no answer, so the two stay
  // apart.
  const reading = readAssignmentAnswer(
    { type: "noul", noul: 0.9 },
    Object.keys(criteriaForKind("api")),
    {},
  );
  assert.equal(reading.selected, null);
  assert.equal(reading.degraded, true);
  assert.match(reading.reason, /noul answer, not a choice/);
});

// --- the stage -----------------------------------------------------------

test("the stage puts the assignments on the run's state", async () => {
  const state: State = { contractCards: [API_CARD, DOCS_CARD] };
  await assignmentSubStage(
    baseCtx as unknown as Ctx,
    makeDeps({
      decide: async () =>
        served({
          contract_0: choice("failure"),
          contract_1: choice("documentation"),
        }),
    }) as unknown as Deps,
    {},
    state,
  );
  assert.equal(state.contractAssignments?.length, 2);
  assert.deepEqual(state.contractAssignments?.[0]?.bundles, ["failure", "maintainability"]);
  assert.deepEqual(state.contractAssignments?.[1]?.bundles, ["documentation"]);
});

test("the stage is fail-open: an assignment that throws leaves the always-on bundles", async () => {
  const state: State = { contractCards: [API_CARD] };
  await assignmentSubStage(
    baseCtx as unknown as Ctx,
    makeDeps() as unknown as Deps,
    {
      runBundleAssignment: async () => {
        throw new Error("the assignment blew up");
      },
    },
    state,
  );
  assert.deepEqual(state.contractAssignments?.[0]?.bundles, ["maintainability"]);
  assert.equal(state.contractAssignments?.[0]?.degraded, true);
});

test("the stage with no contract cards assigns nothing", async () => {
  const state: State = {};
  await assignmentSubStage(
    baseCtx as unknown as Ctx,
    makeDeps() as unknown as Deps,
    {},
    state,
  );
  assert.deepEqual(state.contractAssignments, []);
});
