// BOOP-367: the contract test for the durable workflow engine.
//
// The spec lives in docs/workflow-contract.md. That document carries a
// machine-readable block — the stage tables, each stage's gate
// precondition, and each stage's failure mode. This file parses that
// block and checks it against the code, so the document and the runner
// cannot drift apart.
//
// The checks run in three directions:
//
//   - the document against the stage lists (the order, and that every
//     stage is covered);
//   - the document against the gates (each gate is exercised against
//     a state that violates its documented precondition and one that
//     satisfies it);
//   - the document against the stage declarations (the failure mode
//     each stage carries in the code).
//
// The test is one-directional on purpose: the document is the contract,
// and the code is the implementation. When a stage is added, the
// implementation lands first and the document changes in the same
// commit; the failure this file reports is "the document is stale".

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { STAGES, REVIEW_SUB_STAGES } from "./workflow.ts";
import type { Ctx, Deps, GateResult, State } from "../types.ts";

const CONTRACT_PATH = fileURLToPath(
  new URL("../../../../docs/workflow-contract.md", import.meta.url),
);

type FailureMode = "closed" | "forward";

type ContractStage = {
  id: string;
  precondition: string;
  criterion: string;
  failureMode: FailureMode;
};

type Precondition = {
  subject: string;
  requires: string[];
};

type Contract = {
  contractVersion: number;
  failureModes: FailureMode[];
  preconditions: Record<string, Precondition>;
  macroStages: ContractStage[];
  subStages: ContractStage[];
  clauses: Array<{ id: string; title: string; tickets: string[] }>;
};

const contractMarkdown = readFileSync(CONTRACT_PATH, "utf8");

function extractContract(): Contract {
  // The document carries exactly one fenced json block: the
  // contract. More than one means the document grew a second
  // machine-readable section and the parser would silently read the
  // wrong one.
  const blocks = [...contractMarkdown.matchAll(/```json\n([\s\S]*?)\n```/g)];
  assert.equal(
    blocks.length,
    1,
    `docs/workflow-contract.md must carry exactly one fenced json block, found ${blocks.length}`,
  );
  return JSON.parse(blocks[0][1]) as Contract;
}

const contract = extractContract();

/** The stage contract entry for a stage id, in either list. */
function entryFor(id: string): ContractStage {
  const entry = [...contract.macroStages, ...contract.subStages].find(
    (s) => s.id === id,
  );
  assert.ok(entry, `${id} has no entry in the contract`);
  return entry;
}

// --- the contract itself -------------------------------------------------

test("the contract version is the one this test speaks", () => {
  assert.equal(contract.contractVersion, 1);
});

test("every stage the runner knows about has a contract entry", () => {
  const macroIds = new Set(contract.macroStages.map((s) => s.id));
  const subIds = new Set(contract.subStages.map((s) => s.id));
  for (const stage of STAGES) {
    assert.ok(macroIds.has(stage.id), `${stage.id} is missing from the contract`);
  }
  for (const stage of REVIEW_SUB_STAGES) {
    assert.ok(subIds.has(stage.id), `${stage.id} is missing from the contract`);
  }
});

// --- C1: ordered stages --------------------------------------------------

test("the contract lists the macro stages in the order the runner runs them", () => {
  assert.deepEqual(
    contract.macroStages.map((s) => s.id),
    STAGES.map((s) => s.id),
  );
});

test("the contract lists the sub-stages in the order the runner runs them", () => {
  assert.deepEqual(
    contract.subStages.map((s) => s.id),
    REVIEW_SUB_STAGES.map((s) => s.id),
  );
});

test("every stage id is unique inside its list", () => {
  for (const list of [contract.macroStages, contract.subStages]) {
    const ids = list.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length, "duplicate stage id in the contract");
  }
});

// --- C2: criteria gates --------------------------------------------------

/**
 * A state that satisfies every precondition: the gates that check a
 * fact must see it, and the gates that check nothing must still be
 * open.
 */
function satisfyingState(): State {
  return {
    openrouterApiKey: "sk-test",
    octokit: {} as State["octokit"],
    review: { summary: "a review", inlineComments: [], confidence: "high" },
    steDriftCount: 0,
  } as unknown as State;
}

/** A state that satisfies no precondition at all. */
function violatingState(): State {
  return {} as unknown as State;
}

/**
 * A state that satisfies every precondition except one.
 *
 * Each requirement is removed on its own: a gate that checks two
 * facts has to fail when either one is missing, and a probe that
 * removed both at once would pass a gate that only checked the
 * first.
 */
function stateMissing(requirement: string): State {
  const state = satisfyingState();
  if (requirement === "openrouterApiKey") delete state.openrouterApiKey;
  if (requirement === "octokit") delete state.octokit;
  if (requirement === "review") delete state.review;
  if (requirement === "reviewSummary") {
    // The review is there; its summary is empty. Removing the whole
    // review would make the gate fail for the wrong reason.
    state.review = { summary: "", inlineComments: [], confidence: "high" };
  }
  if (requirement === "steDriftCount") delete state.steDriftCount;
  return state;
}

test("every stage in the contract names a precondition the contract defines", () => {
  for (const stage of [...contract.macroStages, ...contract.subStages]) {
    assert.ok(
      contract.preconditions[stage.precondition],
      `${stage.id}: unknown precondition "${stage.precondition}"`,
    );
  }
});

test("every stage's criterion names the fact its precondition checks", () => {
  // The prose and the machine-readable id must talk about the same
  // fact, so a criterion cannot drift away from the precondition it
  // claims to describe.
  const otherSubjects = Object.values(contract.preconditions)
    .map((p) => p.subject)
    .filter((s) => s !== "No pre-condition");
  for (const stage of [...contract.macroStages, ...contract.subStages]) {
    const precondition = contract.preconditions[stage.precondition];
    if (precondition.requires.length === 0) {
      // A stage with no pre-condition must not claim one. The
      // criterion says so in the contract's own words, and names no
      // fact from another precondition.
      assert.ok(
        stage.criterion.startsWith(precondition.subject),
        `${stage.id}: the criterion must start with "${precondition.subject}"`,
      );
      for (const subject of otherSubjects) {
        assert.ok(
          !stage.criterion.includes(subject),
          `${stage.id}: the criterion claims "${subject}" but the stage has no pre-condition`,
        );
      }
      continue;
    }
    assert.ok(
      stage.criterion.includes(precondition.subject),
      `${stage.id}: the criterion must mention "${precondition.subject}"`,
    );
  }
});

test("every gate matches its documented precondition", async () => {
  // The gate is exercised against a state that lacks what the
  // precondition requires, where it must refuse, and against a state
  // that has it, where it must let the stage run. A precondition with
  // two facts is checked one fact at a time: a gate that only looked
  // at the first one has to fail the suite.
  const ctx = {} as Ctx;
  const deps = {} as Deps;
  for (const stage of [...STAGES, ...REVIEW_SUB_STAGES]) {
    const entry = entryFor(stage.id);
    const precondition = contract.preconditions[entry.precondition];
    assert.ok(precondition, `${stage.id}: unknown precondition`);

    for (const requirement of precondition.requires) {
      const missing: GateResult = await stage.gate(
        stateMissing(requirement),
        ctx,
        deps,
      );
      assert.equal(
        missing.ok,
        false,
        `${stage.id}: the gate must refuse without ${requirement}`,
      );
    }

    const present: GateResult = await stage.gate(satisfyingState(), ctx, deps);
    assert.equal(
      present.ok,
      true,
      `${stage.id}: the gate must open when ${precondition.subject} is there`,
    );
  }
});

test("a gate that checks nothing is open for a state with nothing in it", async () => {
  // The "always" precondition means exactly that: the gate does not
  // read the state.
  for (const stage of [...STAGES, ...REVIEW_SUB_STAGES]) {
    const entry = entryFor(stage.id);
    if (entry.precondition !== "always") continue;
    const result: GateResult = await stage.gate(
      violatingState(),
      {} as Ctx,
      {} as Deps,
    );
    assert.equal(result.ok, true, `${stage.id}: the gate must be open`);
  }
});

// --- C8: the failure budget ----------------------------------------------

test("every stage's failure mode in the contract is the one the code carries", () => {
  for (const stage of [...STAGES, ...REVIEW_SUB_STAGES]) {
    const entry = entryFor(stage.id);
    assert.equal(
      stage.failureMode,
      entry.failureMode,
      `${stage.id}: the contract says "${entry.failureMode}", the code says "${stage.failureMode}"`,
    );
  }
});

test("every stage uses a failure mode from the contract's vocabulary", () => {
  const allowed = new Set<string>(contract.failureModes);
  for (const stage of [...STAGES, ...REVIEW_SUB_STAGES]) {
    assert.ok(
      allowed.has(stage.failureMode),
      `${stage.id}: unknown failure mode "${stage.failureMode}"`,
    );
  }
});

test("the prose and the machine-readable contract name the same closed stages", () => {
  // The prose sentence is what a reader trusts; the JSON is what the
  // code compares against. They must agree, or one of them is a lie.
  const sentence = contractMarkdown.match(
    /The closed stages are ([^.]+?) at the macro level, and ([^.]+?) at the sub level\./,
  );
  assert.ok(sentence, "the document must name the closed stages in prose");

  const named = [...sentence[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const namedSub = [...sentence[2].matchAll(/`([^`]+)`/g)].map((m) => m[1]);

  const closedMacro = contract.macroStages
    .filter((s) => s.failureMode === "closed")
    .map((s) => s.id);
  const closedSub = contract.subStages
    .filter((s) => s.failureMode === "closed")
    .map((s) => s.id);

  assert.deepEqual(named, closedMacro);
  assert.deepEqual(namedSub, closedSub);
});

test("the closed set does not grow", () => {
  // The failure budget rests on there being few ways to fail a whole
  // run. The set is exact, not a ceiling: a new closed stage is a
  // contract change and has to change the number here.
  const closed = [...STAGES, ...REVIEW_SUB_STAGES].filter(
    (s) => s.failureMode === "closed",
  );
  assert.equal(
    closed.length,
    7,
    `the closed set changed: ${closed.map((s) => s.id).join(", ")}`,
  );
});

// --- the clause table ----------------------------------------------------

test("every clause is listed in the conformance table", () => {
  for (const clause of contract.clauses) {
    // The table's columns are padded by the markdown formatter, so
    // match the cell, not the row.
    const cell = new RegExp(`^\\|\\s*${clause.id}\\s*\\|`, "m");
    assert.ok(
      cell.test(contractMarkdown),
      `${clause.id} must appear in the conformance table`,
    );
  }
});

test("every clause has a section in the prose", () => {
  for (const clause of contract.clauses) {
    assert.ok(
      contractMarkdown.includes(`### ${clause.id} — `),
      `${clause.id} must have a section of its own`,
    );
  }
});

test("the clause set is the one the document describes", () => {
  assert.deepEqual(
    contract.clauses.map((c) => c.id),
    ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9"],
  );
});

test("every clause names the ticket that implements it", () => {
  for (const clause of contract.clauses) {
    assert.ok(
      clause.tickets.length > 0,
      `${clause.id} must name at least one ticket`,
    );
    for (const ticket of clause.tickets) {
      assert.match(ticket, /^BOOP-\d+$/, `${clause.id}: ${ticket} is not a ticket id`);
    }
  }
});
