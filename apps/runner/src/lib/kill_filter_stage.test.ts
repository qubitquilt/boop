// Tests for the kill-filter sub-stage's wiring into the rule
// escalator.
//
// kill_filter.test.ts owns the pure gate; this suite owns the
// sub-stage in workflow_findings_stages.ts. CT-1 / PR #853 F5: the
// escalator's unit tests call `escalateFindingsWithDecision` with a
// hand-built change object, so a swapped argument or a dropped `ctx`
// field at the call site could not fail any suite. The test below
// runs the sub-stage itself with the `rule_escalate` switch on and a
// fake decider, and pins that the decision state carries the run's
// real changed paths and walkthrough.

import { test } from "node:test";
import assert from "node:assert/strict";

import { killFilterSubStage } from "./workflow_findings_stages.ts";
import type { Ctx, Finding, State } from "../types.ts";
import { recordingDeps } from "./workflow_test_helpers.ts";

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

// The request shape `escalateFindingsWithDecision` builds: the diff
// (files + walkthrough summary) plus one finding per question. Typed
// here so the assertions read against the contract, not `any`.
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
      return {
        answers: {
          sev_0: {
            type: "choice",
            choice: "blocking",
            confidence: 0.9,
            probabilities: { blocking: 0.9 },
          },
        },
        model: "m",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  const state = {
    findings: [FLAGGED],
    rejectedFindings: [],
    walkthrough: WALKTHROUGH,
  } as unknown as State;

  await killFilterSubStage(stageCtx(), deps, {}, state);

  assert.ok(captured, "the escalator issued its decision request");
  assert.deepEqual(captured.state.diff.files, CHANGED_PATHS,
    "the change object carries ctx.changedPaths, not a stand-in");
  assert.equal(captured.state.diff.summary, WALKTHROUGH,
    "the change object carries state.walkthrough, not a stand-in");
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
  const gate = deps.calls.log.find(
    (l: { stage: string; msg: string; extra?: unknown }) =>
      l.stage === "kill-filter" && l.msg === "applied mechanical gate",
  );
  assert.ok(gate, "the stage logged its gate report");
  assert.equal(
    (gate.extra as { rule_escalations?: { escalated?: number } }).rule_escalations
      ?.escalated,
    1,
  );
});
