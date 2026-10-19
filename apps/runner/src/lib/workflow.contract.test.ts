// BOOP-367: the contract test for the durable workflow engine.
//
// The spec lives in docs/workflow-contract.md. That document carries a
// machine-readable block — the stage tables, their gate criteria, and
// each stage's failure mode. This file parses that block and compares
// it with the code, so the document and the runner cannot drift apart.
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

const CONTRACT_PATH = fileURLToPath(
  new URL("../../../../docs/workflow-contract.md", import.meta.url),
);

type FailureMode = "closed" | "forward";

type ContractStage = {
  id: string;
  criterion: string;
  failure: FailureMode;
};

type Contract = {
  contractVersion: number;
  failureModes: FailureMode[];
  macroStages: ContractStage[];
  subStages: ContractStage[];
  clauses: Array<{ id: string; title: string; tickets: string[] }>;
};

const contractMarkdown = readFileSync(CONTRACT_PATH, "utf8");

function extractContract(): Contract {
  // The contract is the last fenced json block in the document. The
  // document has exactly one; taking the last keeps the parser
  // independent of where the prose puts it.
  const blocks = [...contractMarkdown.matchAll(/```json\n([\s\S]*?)\n```/g)];
  const last = blocks[blocks.length - 1];
  assert.ok(last, "docs/workflow-contract.md must carry a fenced json contract");
  return JSON.parse(last[1]) as Contract;
}

const contract = extractContract();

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

test("the contract covers every stage the runner knows about", () => {
  // The other direction of the same comparison: a stage in the code
  // with no contract entry would be a stage nobody reviewed.
  const macroIds = new Set(contract.macroStages.map((s) => s.id));
  const subIds = new Set(contract.subStages.map((s) => s.id));
  for (const stage of STAGES) {
    assert.ok(macroIds.has(stage.id), `${stage.id} is missing from the contract`);
  }
  for (const stage of REVIEW_SUB_STAGES) {
    assert.ok(subIds.has(stage.id), `${stage.id} is missing from the contract`);
  }
});

// --- C2: criteria gates --------------------------------------------------

test("every stage in the contract declares a gate criterion", () => {
  for (const stage of [...contract.macroStages, ...contract.subStages]) {
    assert.equal(
      typeof stage.criterion,
      "string",
      `${stage.id}: the contract must state the gate criterion`,
    );
    assert.ok(
      stage.criterion.trim().length > 0,
      `${stage.id}: the gate criterion must not be empty`,
    );
  }
});

test("every stage in the runner declares a gate", () => {
  for (const stage of [...STAGES, ...REVIEW_SUB_STAGES]) {
    assert.equal(
      typeof stage.gate,
      "function",
      `${stage.id}: the executor calls stage.gate before the stage runs`,
    );
  }
});

// --- C8: the failure budget ----------------------------------------------

test("every stage uses a failure mode from the contract's vocabulary", () => {
  const allowed = new Set<string>(contract.failureModes);
  for (const stage of [...contract.macroStages, ...contract.subStages]) {
    assert.ok(
      allowed.has(stage.failure),
      `${stage.id}: unknown failure mode "${stage.failure}"`,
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
    .filter((s) => s.failure === "closed")
    .map((s) => s.id);
  const closedSub = contract.subStages
    .filter((s) => s.failure === "closed")
    .map((s) => s.id);

  assert.deepEqual(named, closedMacro);
  assert.deepEqual(namedSub, closedSub);
});

test("the closed set stays small", () => {
  // The failure budget rests on there being few ways to fail a whole
  // run. A closed stage is one of them, so the set must not grow
  // quietly. Raising this ceiling is a contract change.
  const closed = [...contract.macroStages, ...contract.subStages].filter(
    (s) => s.failure === "closed",
  );
  assert.ok(
    closed.length <= 8,
    `the closed set grew to ${closed.length} stages: ${closed.map((s) => s.id).join(", ")}`,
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
