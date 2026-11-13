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
// The broken-contract cases are the second voice: they feed the
// precondition and criterion guards a contract that breaks the rule
// each guard exists for, so a weakened assertion fails its own case
// instead of shipping green.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { STAGES, REVIEW_SUB_STAGES } from "./workflow.ts";
import type { Ctx, Deps, GateResult, StageFailureMode, State } from "../types.ts";

const CONTRACT_PATH = fileURLToPath(
  new URL("../../../../docs/workflow-contract.md", import.meta.url),
);

type ContractStage = {
  id: string;
  precondition: string;
  criterion: string;
  failureMode: StageFailureMode;
};

type Precondition = {
  /** The fact the precondition checks; null when it checks nothing. */
  subject: string | null;
  requires: string[];
};

type Contract = {
  contractVersion: number;
  failureModes: StageFailureMode[];
  preconditions: Record<string, Precondition>;
  macroStages: ContractStage[];
  subStages: ContractStage[];
  clauses: Array<{ id: string; title: string; tickets: string[] }>;
};

const contractMarkdown = readFileSync(CONTRACT_PATH, "utf8");

/**
 * The id of the precondition that checks nothing, and the phrase the
 * contract uses for a stage with no pre-condition.
 *
 * The id is the branch, not the length of the requirements list: a
 * precondition that names a fact and forgets to require it would
 * otherwise read as one that requires nothing.
 */
const NO_PRECONDITION_ID = "always";
const NO_PRECONDITION_PHRASE = "No pre-condition";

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
    providerApiKey: "sk-test",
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
  switch (requirement) {
    case "providerApiKey":
      delete state.providerApiKey;
      return state;
    case "octokit":
      delete state.octokit;
      return state;
    case "review":
      delete state.review;
      return state;
    case "reviewSummary":
      // The review is there; its summary is empty. Removing the whole
      // review would make the gate fail for the wrong reason.
      state.review = { summary: "", inlineComments: [], confidence: "high" };
      return state;
    case "steDriftCount":
      delete state.steDriftCount;
      return state;
    default:
      // An unknown requirement must be a loud failure. Returning the
      // satisfying state would report a gate fault where the gate is
      // correct, and a renamed requirement would read as a broken
      // gate instead of a broken contract.
      throw new Error(`stateMissing: unknown requirement "${requirement}"`);
  }
}

test("every stage in the contract names a precondition the contract defines", () => {
  for (const stage of [...contract.macroStages, ...contract.subStages]) {
    assert.ok(
      contract.preconditions[stage.precondition],
      `${stage.id}: unknown precondition "${stage.precondition}"`,
    );
  }
});

function assertPreconditionsRequireSomething(candidate: Contract): void {
  for (const [id, precondition] of Object.entries(candidate.preconditions)) {
    if (id === NO_PRECONDITION_ID) continue;
    assert.ok(
      precondition.requires.length > 0,
      `the "${id}" precondition must require something`,
    );
  }
}

function assertCriteriaMatchPreconditions(candidate: Contract): void {
  // The prose and the machine-readable id must talk about the same
  // fact, so a criterion cannot drift away from the precondition it
  // claims to describe.
  // The subject guard rejects null and the empty string, so this
  // list excludes both: an empty subject here would make
  // includes("") vacuously true and blame the wrong stage.
  const otherSubjects = Object.values(candidate.preconditions)
    .map((p) => p.subject)
    .filter((s): s is string => s !== null && s !== "");
  for (const stage of [...candidate.macroStages, ...candidate.subStages]) {
    const precondition = candidate.preconditions[stage.precondition];
    if (stage.precondition === NO_PRECONDITION_ID) {
      // A stage with no pre-condition must not claim one. The
      // criterion says so in the contract's own words, and names no
      // fact from another precondition.
      assert.ok(
        stage.criterion.startsWith(NO_PRECONDITION_PHRASE),
        `${stage.id}: the criterion must start with "${NO_PRECONDITION_PHRASE}"`,
      );
      for (const subject of otherSubjects) {
        assert.ok(
          !stage.criterion.includes(subject),
          `${stage.id}: the criterion claims "${subject}" but the stage has no pre-condition`,
        );
      }
      continue;
    }
    // A precondition that requires a fact has to name it, and the
    // criterion has to name it too. A truthiness guard also rejects
    // the empty string, which every criterion would otherwise contain.
    const subject = precondition.subject;
    assert.ok(
      subject,
      `${stage.id}: the precondition "${stage.precondition}" requires ${precondition.requires.join(", ")} and must name the fact it checks`,
    );
    assert.ok(
      stage.criterion.includes(subject),
      `${stage.id}: the criterion must mention "${subject}"`,
    );
  }
}

test("every precondition other than always requires something", () => {
  assertPreconditionsRequireSomething(contract);
});

test("every stage's criterion names the fact its precondition checks", () => {
  assertCriteriaMatchPreconditions(contract);
});

/**
 * A minimal contract that isolates one stage, so a guard can be
 * tested against a contract that breaks exactly one rule.
 *
 * The precondition id and the stage-list name are parameters on
 * purpose: the always branch and the subStages leg of the guards
 * have no other case that fails when they are weakened, so a test
 * has to reach them. The entry the stage points at replaces the
 * map's entry of the same id; the real entries stay, so an always
 * case still sees the facts it must not claim.
 */
function brokenContract(
  preconditionId: string,
  precondition: Precondition,
  criterion: string,
  stageList: "macroStages" | "subStages" = "macroStages",
): Contract {
  const stage: ContractStage = {
    id: "broken",
    precondition: preconditionId,
    criterion,
    failureMode: "forward",
  };
  return {
    ...contract,
    preconditions: {
      ...contract.preconditions,
      [preconditionId]: precondition,
    },
    macroStages: stageList === "macroStages" ? [stage] : [],
    subStages: stageList === "subStages" ? [stage] : [],
  };
}

test("the subject guard rejects a required fact with no subject", () => {
  const broken = brokenContract(
    "broken",
    { subject: "", requires: ["review"] },
    "state.review exists.",
  );
  // The empty subject is deliberate: includes("") would pass if the
  // subject guard were removed.
  assert.throws(
    () => assertCriteriaMatchPreconditions(broken),
    /must name the fact it checks/,
  );
});

test("the requirement guard rejects a precondition that requires nothing", () => {
  const broken = brokenContract(
    "broken",
    { subject: "state.review", requires: [] },
    "state.review exists.",
  );
  assert.throws(
    () => assertPreconditionsRequireSomething(broken),
    /"broken" precondition must require something/,
  );
});

test("the criterion guard rejects a criterion that names no fact", () => {
  const broken = brokenContract(
    "broken",
    { subject: "state.review", requires: ["review"] },
    "The review exists.",
  );
  assert.throws(
    () => assertCriteriaMatchPreconditions(broken),
    /criterion must mention "state.review"/,
  );
});

test("the always branch rejects a criterion without the no-precondition phrase", () => {
  const broken = brokenContract(
    NO_PRECONDITION_ID,
    { subject: null, requires: [] },
    "The stage always runs.",
  );
  assert.throws(
    () => assertCriteriaMatchPreconditions(broken),
    /the criterion must start with "No pre-condition"/,
  );
});

test("the always branch rejects a criterion that claims another precondition's fact", () => {
  const broken = brokenContract(
    NO_PRECONDITION_ID,
    { subject: null, requires: [] },
    "No pre-condition. state.review is set.",
  );
  assert.throws(
    () => assertCriteriaMatchPreconditions(broken),
    /the criterion claims "state.review" but the stage has no pre-condition/,
  );
});

test("the subject guard runs over the sub-stage list too", () => {
  // The same broken shape as the subject-guard case, placed in
  // subStages: a loop that dropped the sub-stage leg would check
  // nothing here and stay green.
  const broken = brokenContract(
    "broken",
    { subject: "", requires: ["review"] },
    "state.review exists.",
    "subStages",
  );
  assert.throws(
    () => assertCriteriaMatchPreconditions(broken),
    /must name the fact it checks/,
  );
});

test("an unreferenced empty subject does not fail the always branch", () => {
  // The empty subject is deliberate: reverting the truthiness filter
  // in otherSubjects would make includes("") vacuously true, and this
  // case would fail with the wrong guard blamed. With the filter in
  // place the subject is unreferenced, so the always branch is clean.
  const broken = brokenContract(
    "always",
    { subject: "", requires: [] },
    "No pre-condition. The stage runs.",
  );
  assert.doesNotThrow(() => assertCriteriaMatchPreconditions(broken));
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
    if (entry.precondition === NO_PRECONDITION_ID) {
      // The precondition that checks nothing requires nothing, and
      // the gate is open for any state.
      assert.equal(
        precondition.requires.length,
        0,
        `${stage.id}: the "${NO_PRECONDITION_ID}" precondition must require nothing`,
      );
    }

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

test("a gate is a read: it does not change the state (C2)", async () => {
  // C2 says a gate reads the state, it does not write it. A gate
  // that mutated the state would make the same gate answer
  // differently the second time it runs, and the resume path re-runs
  // gates.
  const ctx = {} as Ctx;
  const deps = {} as Deps;
  for (const stage of [...STAGES, ...REVIEW_SUB_STAGES]) {
    const state = satisfyingState();
    const before = JSON.stringify(state);
    await stage.gate(state, ctx, deps);
    assert.equal(
      JSON.stringify(state),
      before,
      `${stage.id}: the gate must not change the state`,
    );
  }
});

test("a gate that checks nothing is open for a state with nothing in it", async () => {
  // The "always" precondition means exactly that: the gate does not
  // read the state.
  for (const stage of [...STAGES, ...REVIEW_SUB_STAGES]) {
    const entry = entryFor(stage.id);
    if (entry.precondition !== NO_PRECONDITION_ID) continue;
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
  // The paragraph that names the closed stages, however it is
  // worded. A copy-edit that keeps the names passes; one that drops
  // them fails, because the prose has to name the set.
  const paragraph = contractMarkdown
    .split(/\n\n/)
    .find((block) => block.includes("closed stages are"));
  assert.ok(paragraph, "the document must name the closed stages in prose");

  // Only the backticked names that are stage ids count: the
  // paragraph may also mention a file.
  const stageIds = new Set(
    [...STAGES, ...REVIEW_SUB_STAGES].map((s) => s.id),
  );
  const named = [...paragraph.matchAll(/`([^`]+)`/g)]
    .map((m) => m[1])
    .filter((id) => stageIds.has(id));
  // A stage id says which list it belongs to; the prose is not asked
  // to name one specific stage of each list.
  const subStageIds = new Set(REVIEW_SUB_STAGES.map((s) => s.id));
  const namedSub = named.filter((id) => subStageIds.has(id));
  const namedMacro = named.filter((id) => !subStageIds.has(id));

  const closedMacro = contract.macroStages
    .filter((s) => s.failureMode === "closed")
    .map((s) => s.id);
  const closedSub = contract.subStages
    .filter((s) => s.failureMode === "closed")
    .map((s) => s.id);

  assert.deepEqual(namedMacro, closedMacro);
  assert.deepEqual(namedSub, closedSub);
});

test("the closed set is exactly the stages the contract names", () => {
  // The failure budget rests on there being few ways to fail a whole
  // run. The set is pinned by identity, not by count: a count would
  // let two stages swap modes and stay green.
  const closed = [...STAGES, ...REVIEW_SUB_STAGES]
    .filter((s) => s.failureMode === "closed")
    .map((s) => s.id);
  assert.deepEqual(closed, [
    "handshake",
    "fetch",
    "sniff",
    "summary",
    "inlines",
    "cleanup",
    "scope",
    "gather",
  ]);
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
    ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11"],
  );
});

test("every clause names the ticket that implements it", () => {
  for (const clause of contract.clauses) {
    assert.ok(
      clause.tickets.length > 0,
      `${clause.id} must name at least one ticket`,
    );
    for (const ticket of clause.tickets) {
      assert.match(ticket, /^(?:BOOP-\d+|#\d+)$/, `${clause.id}: ${ticket} is not a ticket id`);
    }
  }
});
