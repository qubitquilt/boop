import { test } from "node:test";
import assert from "node:assert/strict";

import { adversarySubStage } from "./workflow.ts";
import type { Ctx, Deps, Finding, State } from "../types.ts";

const ctx = {
  prOwner: "acme",
  prRepo: "boop",
  prNumber: 7,
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
  prBaseRef: "main",
  reviewNumber: 1,
  repoDir: "/work/repo",
} as unknown as Ctx;

function finding(id = "B-1"): Finding {
  return {
    id,
    expert: "correctness",
    severity: "blocking",
    title: "nil return",
    body: "returns nil",
    path: "src/a.ts",
    line: 10,
  };
}

function deps(): Deps {
  return {
    env: { OPENROUTER_API_KEY: "sk-test" },
    log: () => {},
    errlog: () => {},
  } as unknown as Deps;
}

test("a drop reaches the rejected ledger and the summary count", async () => {
  const state = { findings: [finding()], rejectedFindings: [] } as unknown as State;
  await adversarySubStage(ctx, deps(), {
    adversaryPass: async () => ({
      verdicts: [{ id: "B-1", action: "drop", reason: "adversary: drop p(wrong)=0.95" }],
      aiGenerated: false,
      dropThreshold: 0.7,
      ran: true,
    }),
  }, state);
  assert.equal(state.findings?.length, 0);
  assert.equal(state.rejectedFindings?.length, 1);
  assert.equal(state.rejectedFindings?.[0]?.reject_stage, "adversary.rejected");
  assert.equal(state.adversarySummary?.dropped, 1);
  assert.equal(state.adversarySummary?.ran, true);
  assert.equal(state.adversarySummary?.dropThreshold, 0.7);
});

test("the empty-findings branch records a not-run summary", async () => {
  const state = { findings: [], rejectedFindings: [] } as unknown as State;
  await adversarySubStage(ctx, deps(), {
    adversaryPass: async () => {
      throw new Error("the pass must not run on an empty list");
    },
  }, state);
  assert.equal(state.adversarySummary?.ran, false);
  assert.equal(state.adversarySummary?.dropThreshold, 0.7);
  assert.equal(state.adversarySummary?.dropped, 0);
});

test("a drop already in the rejected ledger adds no duplicate and is not counted", async () => {
  const state = {
    findings: [finding()],
    rejectedFindings: [
      { ...finding(), rejected_reason: "prior", reject_stage: "validator.rejected" },
    ],
  } as unknown as State;
  await adversarySubStage(ctx, deps(), {
    adversaryPass: async () => ({
      verdicts: [{ id: "B-1", action: "drop", reason: "adversary: drop" }],
      aiGenerated: false,
      dropThreshold: 0.7,
      ran: true,
    }),
  }, state);
  assert.equal(state.rejectedFindings?.length, 1);
  assert.equal(state.adversarySummary?.dropped, 0);
});

test("the disabled path reports the configured threshold, not zero", async () => {
  const state = { findings: [finding()], rejectedFindings: [] } as unknown as State;
  const d = deps();
  d.env = { OPENROUTER_API_KEY: "sk-test", BOOP_ADVERSARY_ENABLED: "false" };
  await adversarySubStage(ctx, d, {}, state);
  assert.equal(state.adversarySummary?.ran, false);
  assert.equal(state.adversarySummary?.dropThreshold, 0.7);
  assert.equal(state.findings?.length, 1);
});
