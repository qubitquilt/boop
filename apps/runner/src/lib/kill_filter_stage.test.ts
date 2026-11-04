// Tests for the kill-filter sub-stage's wiring into the rule
// escalator.
//
// kill_filter.test.ts owns the pure gate; this suite owns the
// sub-stage in workflow_findings_stages.ts. The escalator's unit
// tests call `escalateFindingsWithDecision` directly, so a swapped
// argument or a dropped `ctx` field at the call site could not fail
// any suite. The first test runs the sub-stage itself with the
// `rule_escalate` switch on and a fake decider, and pins that the
// decision state carries the run's real changed paths and
// walkthrough. The rest pin the stage-level behavior of the
// switch-off, equal-tier and lower-tier paths, none of which the
// unit tests drive through the stage.

import { test } from "node:test";
import assert from "node:assert/strict";

import { killFilterSubStage } from "./workflow_findings_stages.ts";
import { REVIEW_SUB_STAGES, runSubWorkflow } from "./workflow.ts";
import type { Ctx, Finding, State } from "../types.ts";
import { fakeCtx, recordingDeps } from "./workflow_test_helpers.ts";

// The boop-210 shape: emoji in a payload built on a code path. The
// body clears the kill filter (path + line + five words) so the
// escalator is the only decision call the stage makes — the
// borderline pass has no drops to review.
const FLAGGED: Finding = {
  id: "O-1",
  expert: "readability",
  severity: "optional",
  title: "emoji in reply body",
  body:
    "The reply body embeds a 🐾 emoji. The reply is built via fmt.Sprintf " +
    "so it ends up in the comment; strip emoji from payloads.",
  path: "apps/receiver/internal/webhook/handler.go",
  line: 789,
};

const CHANGED_PATHS = ["apps/receiver/internal/webhook/handler.go"];
const WALKTHROUGH = "adds a rate-limit reply to the webhook handler";

function stageCtx(): Ctx {
  return {
    prOwner: "acme",
    prRepo: "boop",
    prNumber: 7,
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    prBaseRef: "main",
    reviewNumber: 1,
    jobName: "boop-test",
    decisionModel: null,
    changedPaths: CHANGED_PATHS,
  } as unknown as Ctx;
}

function stageState(): State {
  return {
    findings: [FLAGGED],
    rejectedFindings: [],
    walkthrough: WALKTHROUGH,
  } as unknown as State;
}

// One `choice` answer for the single candidate the regex flags.
function choiceAnswer(choice: string) {
  return {
    answers: {
      sev_0: {
        type: "choice",
        choice,
        confidence: 0.9,
        probabilities: { [choice]: 0.9 },
      },
    },
    model: "m",
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function gateLog(deps: ReturnType<typeof recordingDeps>) {
  return deps.calls.log.find(
    (l: { stage: string; msg: string; extra?: unknown }) =>
      l.stage === "kill-filter" && l.msg === "applied mechanical gate",
  );
}

// The request shape `decideRuleEscalation` builds: the diff (files +
// walkthrough summary) plus one finding per question. Typed here so
// the assertions read against the contract, not `any`.
type EscalateRequest = {
  state: {
    diff: { files: string[]; summary: string };
    findings: Array<{ id: string }>;
  };
  questions: Record<string, unknown>;
};

test("the kill-filter stage passes the real paths and walkthrough to the escalator", async () => {
  let captured: EscalateRequest | undefined;
  const deps = recordingDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async (req: EscalateRequest) => {
      captured = req;
      return choiceAnswer("blocking");
    },
  });
  const state = stageState();

  await killFilterSubStage(stageCtx(), deps, {}, state);

  assert.ok(captured, "the escalator issued its decision request");
  assert.deepEqual(captured.state.diff.files, CHANGED_PATHS,
    "the request carries ctx.changedPaths, not a stand-in");
  assert.equal(captured.state.diff.summary, WALKTHROUGH,
    "the request carries state.walkthrough, not a stand-in");
  assert.deepEqual(
    Object.keys(captured.questions),
    ["sev_0"],
    "one question, for the finding the regex flagged",
  );
  assert.deepEqual(
    captured.state.findings.map((f) => f.id),
    ["O-1"],
  );

  // The decided answer drove the pass: the finding carries the
  // decided tier and the note, and the stage's log records the
  // escalation.
  const out = state.findings?.[0];
  assert.equal(out?.severity, "blocking");
  assert.match(out?.body ?? "", /Escalated to Blocking by runner/);
  assert.equal(
    (gateLog(deps)?.extra as { rule_escalations?: { escalated?: number } })
      .rule_escalations?.escalated,
    1,
  );
});

test("with the switch off the stage issues no decision and the regex escalates", async () => {
  let called = 0;
  const deps = recordingDeps({
    decide: async () => {
      called += 1;
      return choiceAnswer("info");
    },
  });
  const state = stageState();

  await killFilterSubStage(stageCtx(), deps, {}, state);

  assert.equal(called, 0, "no switch, no request");
  assert.equal(state.findings?.[0]?.severity, "blocking", "the regex decides");
  assert.match(state.findings?.[0]?.body ?? "", /Escalated to Blocking by runner/);
});

test("a decided tier equal to the reported one leaves the finding unannotated", async () => {
  const deps = recordingDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async () => choiceAnswer("optional"),
  });
  const state = stageState();

  await killFilterSubStage(stageCtx(), deps, {}, state);

  assert.equal(state.findings?.[0]?.severity, "optional");
  assert.equal(state.findings?.[0]?.body, FLAGGED.body, "no escalation note");
  assert.equal(
    (gateLog(deps)?.extra as { rule_escalations?: { escalated?: number } })
      .rule_escalations?.escalated,
    0,
  );
});

test("a decided tier below the reported one leaves the finding unannotated", async () => {
  const deps = recordingDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async () => choiceAnswer("info"),
  });
  const state = stageState();

  await killFilterSubStage(stageCtx(), deps, {}, state);

  assert.equal(state.findings?.[0]?.severity, "info");
  assert.equal(state.findings?.[0]?.body, FLAGGED.body, "no escalation note");
  assert.equal(
    (gateLog(deps)?.extra as { rule_escalations?: { escalated?: number } })
      .rule_escalations?.escalated,
    0,
  );
});

test("the escalator judges from the full changed set when the scope has it", async () => {
  // ctx.changedPaths is the selection subset when selection ran; the
  // scope owns the PR's changed files. The decision must see the
  // change, not the reviewed slice.
  let captured: EscalateRequest | undefined;
  const deps = recordingDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async (req: EscalateRequest) => {
      captured = req;
      return choiceAnswer("blocking");
    },
  });
  const ctx = {
    ...stageCtx(),
    scope: { changedFiles: ["a.ts", "b.ts", "c.ts"] },
  } as unknown as Ctx;
  const state = stageState();

  await killFilterSubStage(ctx, deps, {}, state);

  assert.deepEqual(captured?.state.diff.files, [
    "apps/receiver/internal/webhook/handler.go",
    "a.ts",
    "b.ts",
    "c.ts",
  ]);
});

test("a placeholder walkthrough is not sent as the change summary", async () => {
  // The sentinel prefix is the only placeholder signal available at
  // this stage; a sentence that says nothing about the change must
  // not be handed to the decision as if it did.
  let captured: EscalateRequest | undefined;
  const deps = recordingDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async (req: EscalateRequest) => {
      captured = req;
      return choiceAnswer("blocking");
    },
  });
  const state = {
    ...stageState(),
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
  } as unknown as State;

  await killFilterSubStage(stageCtx(), deps, {}, state);

  assert.ok(captured, "the decision still runs");
  assert.equal(captured?.state.diff.summary, "");
});

test("an escalated finding reaches the narrator with its decided tier and note", async () => {
  // The stage tests stop at state.findings; this carries the
  // escalation through the rest of the review sub-workflow into the
  // narrator's input, which is what the posted summary renders from.
  let narrated: Finding[] = [];
  const deps = recordingDeps({
    env: { BOOP_DECISION_RULE_ESCALATE: "1" },
    decide: async () => choiceAnswer("blocking"),
  });
  const overrides = {
    generateWalkthrough: async () => ({ walkthrough: WALKTHROUGH, telemetry: null }),
    classify: async () => ({ type: "bug-fix", confidence: "high" }),
    pickExperts: () => ["scenario-walk"],
    runExperts: async () => ({ findings: [FLAGGED], lensTelemetry: [], failed: [] }),
    gather: (findings: Finding[]) => findings,
    narrate: async (findings: Finding[]) => {
      narrated = findings;
      return { summary: "s", inlineComments: [], confidence: "medium", telemetry: null };
    },
  };

  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx, changedPaths: CHANGED_PATHS },
    deps,
    overrides as never,
    { openrouterApiKey: "fake" } as never,
  );

  assert.equal(narrated.length, 1);
  assert.equal(narrated[0]?.severity, "blocking");
  assert.match(narrated[0]?.body ?? "", /Escalated to Blocking by runner/);
});
