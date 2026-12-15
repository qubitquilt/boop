// Tests for the answer orchestrator (BOOP-1375).
//
// The packets answer; the orchestrator reads the answers. These tests
// pin the behavior the ticket owes:
//
//   1. One call takes the plan and every packet's answer, and returns
//      the deduped findings, the inline set, the summary set, the
//      dropped set, the follow-up packets, and the uncovered contracts.
//   2. A finding the orchestrator cannot judge is KEPT, not dropped.
//      Every drop carries a reason.
//   3. Each unverified concern becomes at most one follow-up packet,
//      and the number of follow-ups is bounded.
//   4. Fail-open: a failed call, a malformed answer, and a missing
//      answer all still yield a usable review.
//   5. The mechanical kill filter still runs: the orchestrator feeds
//      it, it does not replace it.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ORCHESTRATOR_MAX_FINDINGS,
  ORCHESTRATOR_MAX_FOLLOW_UPS,
  ORCHESTRATOR_MAX_INLINE,
  buildFollowUps,
  buildOrchestratorPrompt,
  parseOrchestratorAnswer,
  runAnswerOrchestrator,
} from "./answer_orchestrator.ts";
import { orchestratorSubStage } from "./workflow_findings_stages.ts";
import { emptyPacketAnswer } from "./packet_reader.ts";
import { killFilter } from "./kill_filter.ts";
import type {
  Ctx,
  Deps,
  Finding,
  Packet,
  PacketAnswer,
  PacketResult,
  Plan,
  State,
} from "../types.ts";
import type { PoolEntry } from "./answer_orchestrator.ts";

// --- fixtures ------------------------------------------------------------

const WORKFLOW = "apps/runner/src/lib/workflow.ts";
const STORE = "apps/runner/src/lib/store.ts";

const DISPATCH_PACKET: Packet = {
  index: 0,
  bundles: ["behavior"],
  contracts: ["the review dispatch pipeline"],
  ranges: [{ path: WORKFLOW, start: 11, end: 15 }],
};

const STORE_PACKET: Packet = {
  index: 1,
  bundles: ["failure"],
  contracts: ["the session write path"],
  ranges: [{ path: STORE, start: 40, end: 44 }],
};

const PLAN: Plan = {
  packets: [DISPATCH_PACKET, STORE_PACKET],
  coverage: { changedRanges: 2, assignedRanges: 2, complete: true },
  ceiling: 8,
  ceilingExceeded: false,
};

const baseCtx = {
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: 42,
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
  prBaseRef: "main",
  paths: { repoDir: "/work/repo" },
  openrouterModel: "test-model",
  expertTimeoutMs: 1000,
} as unknown as Ctx;

function finding(over: Partial<Finding> & { id: string }): Finding {
  return {
    expert: "behavior",
    severity: "follow-up",
    title: "the plan is never read",
    body: "the dispatch ignores the plan it was handed, so nothing is scoped.",
    ...over,
  };
}

function answer(over: Partial<PacketAnswer> = {}): PacketAnswer {
  return { ...emptyPacketAnswer(), ...over };
}

function packetResult(index: number, over: Partial<PacketResult> = {}): PacketResult {
  return {
    index,
    answer: answer(),
    malformed: false,
    failed: false,
    reason: "",
    telemetry: null,
    ...over,
  };
}

/**
 * A call fake that replies with the given text and records the prompts
 * it was asked.
 */
function fakeCall(text: string) {
  const calls: string[] = [];
  const fn = async (prompt: string) => {
    calls.push(prompt);
    return {
      text,
      model: "test-model",
      usage: { prompt_tokens: 11, completion_tokens: 7, cost: 0.5 },
    };
  };
  return { calls, fn };
}

function makeDeps(callOpenRouter: unknown, decide?: unknown): Deps {
  return {
    callOpenRouter,
    env: { OPENROUTER_API_KEY: "test-key" },
    // The completeness score (BOOP-1376) rides BESIDE the adjudication
    // call, as its own Decisions API request. The seam answers nothing,
    // so no packet earns a follow-up here — and no test ever reaches
    // the network.
    decide:
      decide ??
      (async () => ({
        answers: {},
        model: "typesafe/jev-1.13-20260917",
        usage: { input_tokens: 0, output_tokens: 0 },
      })),
    log: () => {},
    errlog: () => {},
    execFile: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    paths: { repoDir: "/work/repo", configSrc: "/fake/config" },
  } as unknown as Deps;
}

// Two packets, each with one finding.
const ANSWERS: PacketResult[] = [
  packetResult(0, {
    answer: answer({
      verdict: "concerns",
      findings: [
        finding({
          id: "packet-0-0",
          severity: "blocking",
          title: "the plan is never read",
          body: "the dispatch ignores the plan it was handed, so nothing is scoped.",
          path: WORKFLOW,
          line: 12,
        }),
      ],
    }),
  }),
  packetResult(1, {
    answer: answer({
      verdict: "concerns",
      findings: [
        finding({
          id: "packet-1-0",
          expert: "failure",
          title: "the write swallows the error",
          body: "the session write swallows the error and reports success anyway.",
          path: STORE,
          line: 41,
        }),
      ],
    }),
  }),
];

// --- the call -------------------------------------------------------------

test("one call takes the plan and every answer, and returns the six outputs", async () => {
  const call = fakeCall(
    JSON.stringify({
      findings: [
        { id: "f0", verdict: "confirmed", placement: "inline", reason: "the author would have to agree" },
        { id: "f1", verdict: "confirmed", placement: "summary", reason: "real, but not worth a comment" },
      ],
    }),
  );
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    ANSWERS,
  );

  // One call, and the prompt carried the plan and the answers.
  assert.equal(call.calls.length, 1);
  const prompt = call.calls[0] ?? "";
  assert.ok(prompt.includes("the review dispatch pipeline"), prompt);
  assert.ok(prompt.includes("the session write path"), prompt);
  assert.ok(prompt.includes("[f0]"), prompt);
  assert.ok(prompt.includes("[f1]"), prompt);

  // The six outputs.
  assert.equal(result.findings.length, 2);
  assert.equal(result.inline.length, 1);
  assert.equal(result.inline[0]?.id, "packet-0-0");
  assert.equal(result.summary.length, 1);
  assert.equal(result.summary[0]?.id, "packet-1-0");
  assert.deepEqual(result.dropped, []);
  assert.deepEqual(result.followUps, []);
  assert.deepEqual(result.uncoveredContracts, []);
  assert.equal(result.degraded, false);
});

test("the prompt carries the question each packet was asked", async () => {
  const call = fakeCall(JSON.stringify({ findings: [] }));
  await runAnswerOrchestrator(baseCtx, makeDeps(call.fn), PLAN, ANSWERS);
  const prompt = call.calls[0] ?? "";
  // The behavior bundle's question, from the catalog.
  assert.ok(
    prompt.includes("Does the code do what it claims, from input to output?"),
    prompt,
  );
  // The failure bundle's question too.
  assert.ok(
    prompt.includes("What can fail here, and does the failure stay visible to the caller?"),
    prompt,
  );
});

test("the question rides on the decision, so the decision API can ask it", async () => {
  const call = fakeCall(
    JSON.stringify({ findings: [{ id: "f0", verdict: "confirmed", placement: "inline", reason: "stands" }] }),
  );
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    ANSWERS,
  );
  const decision = result.decisions.find((d) => d.id === "packet-0-0");
  assert.ok(decision, "the decision is missing");
  assert.equal(decision.packet, 0);
  assert.equal(decision.bundle, "behavior");
  assert.ok(
    decision.question.includes("Does the code do what it claims, from input to output?"),
    decision.question,
  );
});

// --- the asymmetry --------------------------------------------------------

test("a finding the orchestrator did not judge is kept, not dropped", async () => {
  const call = fakeCall(
    JSON.stringify({ findings: [{ id: "f0", verdict: "confirmed", placement: "inline", reason: "stands" }] }),
  );
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    ANSWERS,
  );
  // f1 was never judged. It is in the summary, and it is not dropped.
  assert.equal(result.summary.length, 1);
  assert.equal(result.summary[0]?.id, "packet-1-0");
  assert.deepEqual(result.dropped, []);
  const decision = result.decisions.find((d) => d.id === "packet-1-0");
  assert.equal(decision?.action, "summary");
  assert.equal(decision?.verdict, "confirmed");
  assert.equal(decision?.unjudged, true);
  assert.ok((decision?.reason ?? "").length > 0, "the reason says why it was kept");
});

test("a verdict outside the vocabulary leaves the finding unjudged and kept", async () => {
  const call = fakeCall(
    JSON.stringify({
      findings: [
        { id: "f0", verdict: "shrug", reason: "hmm" },
        { id: "f1", verdict: "confirmed", placement: "inline", reason: "stands" },
      ],
    }),
  );
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    ANSWERS,
  );
  assert.equal(result.inline.length, 1);
  assert.equal(result.inline[0]?.id, "packet-1-0");
  assert.equal(result.summary.length, 1);
  assert.equal(result.summary[0]?.id, "packet-0-0");
  assert.deepEqual(result.dropped, []);
});

test("a rejection without a reason is not a rejection: the finding is kept", async () => {
  const call = fakeCall(
    JSON.stringify({
      findings: [
        { id: "f0", verdict: "rejected" },
        { id: "f1", verdict: "confirmed", placement: "inline", reason: "stands" },
      ],
    }),
  );
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    ANSWERS,
  );
  assert.deepEqual(result.dropped, []);
  assert.equal(result.summary.length, 1);
  assert.equal(result.summary[0]?.id, "packet-0-0");
  const decision = result.decisions.find((d) => d.id === "packet-0-0");
  assert.equal(decision?.action, "summary");
  assert.equal(decision?.unjudged, true);
});

test("a revised verdict corrects the severity and keeps the finding", async () => {
  const call = fakeCall(
    JSON.stringify({
      findings: [
        {
          id: "f0",
          verdict: "revised",
          severity: "optional",
          placement: "summary",
          reason: "the risk is smaller than the packet reported",
        },
      ],
    }),
  );
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    ANSWERS,
  );
  assert.deepEqual(result.dropped, []);
  const decision = result.decisions.find((d) => d.id === "packet-0-0");
  assert.equal(decision?.verdict, "revised");
  assert.equal(decision?.severity, "optional");
  assert.equal(result.summary[0]?.severity, "optional");
});

test("every drop carries a reason", async () => {
  const call = fakeCall(
    JSON.stringify({
      findings: [
        { id: "f0", verdict: "confirmed", placement: "inline", reason: "stands" },
        { id: "f1", verdict: "rejected", reason: "the session write is not part of this review" },
      ],
    }),
  );
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    ANSWERS,
  );
  assert.equal(result.dropped.length, 1);
  const drop = result.dropped[0];
  assert.equal(drop?.finding.id, "packet-1-0");
  assert.equal(drop?.reason, "the session write is not part of this review");
  assert.equal(drop?.cause, "rejected");
  const decision = result.decisions.find((d) => d.id === "packet-1-0");
  assert.equal(decision?.verdict, "rejected");
  assert.equal(decision?.action, "drop");
});

test("the same finding reported by two packets is one finding, and the repeat carries a reason", async () => {
  const shared = {
    title: "the plan is never read",
    body: "the dispatch ignores the plan it was handed, so nothing is scoped.",
    path: WORKFLOW,
    line: 12,
  };
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "concerns", findings: [finding({ id: "a", ...shared })] }) }),
    packetResult(1, { answer: answer({ verdict: "concerns", findings: [finding({ id: "b", ...shared })] }) }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    answers,
  );
  assert.equal(result.findings.length, 1);
  assert.equal(result.dropped.length, 1);
  assert.equal(result.dropped[0]?.cause, "duplicate");
  assert.ok(
    (result.dropped[0]?.reason ?? "").includes("a"),
    result.dropped[0]?.reason,
  );
});

test("two findings that share a line but not a title are two findings", async () => {
  const answers: PacketResult[] = [
    packetResult(0, {
      answer: answer({
        verdict: "concerns",
        findings: [
          finding({
            id: "a",
            title: "the plan is never read",
            path: WORKFLOW,
            line: 12,
          }),
        ],
      }),
    }),
    packetResult(1, {
      answer: answer({
        verdict: "concerns",
        findings: [
          finding({
            id: "b",
            title: "the range is off by one",
            path: WORKFLOW,
            line: 12,
          }),
        ],
      }),
    }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    answers,
  );
  assert.equal(result.findings.length, 2);
  assert.deepEqual(result.dropped, []);
});

test("two packets that mint the same finding id keep both findings", async () => {
  const answers: PacketResult[] = [
    packetResult(0, {
      answer: answer({
        verdict: "concerns",
        findings: [finding({ id: "finding-1", title: "one", path: WORKFLOW, line: 12 })],
      }),
    }),
    packetResult(1, {
      answer: answer({
        verdict: "concerns",
        findings: [finding({ id: "finding-1", title: "two", path: STORE, line: 41 })],
      }),
    }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    answers,
  );
  assert.equal(result.findings.length, 2);
  const ids = result.findings.map((f) => f.id);
  assert.equal(new Set(ids).size, 2, `the ids must be unique: ${ids.join(", ")}`);
});

// --- the follow-ups -------------------------------------------------------

test("each unverified concern becomes at most one follow-up packet", async () => {
  const concern = {
    kind: "missing-context" as const,
    question: "does the caller handle an empty plan?",
    path: WORKFLOW,
    needed: "the caller's test",
  };
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "incomplete", unverified: [concern] }) }),
    packetResult(1, {
      answer: answer({
        verdict: "incomplete",
        unverified: [{ ...concern, path: STORE }],
      }),
    }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    answers,
  );
  // The two concerns name different paths, so they are two concerns.
  assert.equal(result.followUps.length, 2);
  assert.equal(result.followUps[0]?.kind, "missing-context");
  assert.equal(result.followUps[0]?.question, concern.question);
  assert.equal(result.followUps[0]?.source, 0);
  assert.equal(result.followUps[0]?.merged, 1);
  assert.deepEqual(result.followUps[0]?.contracts, ["the review dispatch pipeline"]);
});

test("the same concern raised by two packets becomes one follow-up", async () => {
  const concern = {
    kind: "missing-context" as const,
    question: "does the caller handle an empty plan?",
    path: WORKFLOW,
  };
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "incomplete", unverified: [concern] }) }),
    packetResult(1, { answer: answer({ verdict: "incomplete", unverified: [concern] }) }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    answers,
  );
  assert.equal(result.followUps.length, 1);
  assert.equal(result.followUps[0]?.merged, 2);
});

test("the number of follow-up packets is bounded", async () => {
  const unverified = Array.from({ length: 12 }, (_unused, index) => ({
    kind: "missing-context" as const,
    question: `question number ${index}`,
    path: `${STORE}.${index}`,
  }));
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "incomplete", unverified }) }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    answers,
  );
  assert.equal(result.followUps.length, ORCHESTRATOR_MAX_FOLLOW_UPS);
  // The follow-ups are the first ones the concerns named.
  assert.equal(result.followUps[0]?.question, "question number 0");
});

// --- BOOP-1376: the completeness score only escalates ---------------------

/** A completeness answer that says every packet answered badly. */
function completenessAnswers(scores: number[]) {
  const answers: Record<string, unknown> = {};
  scores.forEach((noul, i) => {
    answers[`complete_${i}`] = { type: "noul", noul };
  });
  return {
    answers,
    model: "typesafe/jev-1.13-20260917",
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

test("the completeness score never drops a finding (BOOP-1376)", async () => {
  // Both packets scored badly. The score's one power is to ask for
  // another pass: every finding the packets produced still stands.
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn, async () => completenessAnswers([0.1, 0.1])),
    PLAN,
    ANSWERS,
  );
  assert.equal(result.findings.length, 2, "no finding is removed by the score");
  assert.equal(result.inline.length + result.summary.length, 2);
  assert.deepEqual(result.dropped, []);
  // The score is reported, so a reader can see what it said.
  assert.equal(result.completeness.length, 2);
  assert.equal(result.completeness[0]?.verdict, "incomplete");
});

test("a badly scored packet earns one follow-up, scoped to what it did not read", async () => {
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn, async () => completenessAnswers([0.1, 0.9])),
    PLAN,
    ANSWERS,
  );
  // Only the packet that scored badly earns one.
  assert.equal(result.followUps.length, 1);
  const followUp = result.followUps[0]!;
  assert.equal(followUp.source, 0);
  assert.deepEqual(followUp.ranges, DISPATCH_PACKET.ranges);
  assert.equal(followUp.bundle, "behavior");
  // The findings are untouched by the escalation.
  assert.equal(result.findings.length, 2);
});

test("a well scored packet earns no follow-up", async () => {
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn, async () => completenessAnswers([0.9, 0.9])),
    PLAN,
    ANSWERS,
  );
  assert.deepEqual(result.followUps, []);
  assert.equal(result.findings.length, 2);
});

test("a failed completeness request keeps every finding and earns no follow-up", async () => {
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn, async () => {
      throw new Error("503 upstream");
    }),
    PLAN,
    ANSWERS,
  );
  assert.equal(result.findings.length, 2);
  assert.deepEqual(result.followUps, []);
  assert.equal(result.completeness[0]?.verdict, "unknown");
});

test("a missing completeness answer keeps every finding and earns no follow-up", async () => {
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn, async () => ({
      answers: {},
      model: "m",
      usage: { input_tokens: 0, output_tokens: 0 },
    })),
    PLAN,
    ANSWERS,
  );
  assert.equal(result.findings.length, 2);
  assert.deepEqual(result.followUps, []);
});

test("the completeness escalations share the follow-up bound", async () => {
  // The concern follow-ups come first, and the escalation fills what
  // is left: a follow-up is a whole extra review pass, so the count
  // of them is a cost decision.
  //
  // The concerns sit on packet 1 and the incomplete score on packet 0,
  // so the escalation genuinely competes for the bound. Were the
  // escalation merged ahead of the concerns, or the bound not applied,
  // this fixture would show it.
  const unverified = Array.from({ length: 12 }, (_unused, index) => ({
    kind: "missing-context" as const,
    question: `question number ${index}`,
    path: `${STORE}.${index}`,
  }));
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "concerns" }) }),
    packetResult(1, { answer: answer({ verdict: "incomplete", unverified }) }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn, async () => completenessAnswers([0.1, 0.9])),
    PLAN,
    answers,
  );
  // The four concern follow-ups fill the bound, so the escalation from
  // packet 0 is the one the truncation drops.
  assert.equal(result.followUps.length, ORCHESTRATOR_MAX_FOLLOW_UPS);
  assert.deepEqual(
    result.followUps.map((f) => f.source),
    [1, 1, 1, 1],
  );
  // The indices are contiguous: the merged list is renumbered.
  assert.deepEqual(
    result.followUps.map((f) => f.index),
    [0, 1, 2, 3],
  );
});

test("the concern follow-ups come before the completeness escalation", async () => {
  // The escalation from packet 0 loses its place to the concern
  // follow-ups from packet 1, not to packet order: the concern's
  // follow-up is scoped by what it needs, which is more precise than
  // the escalation's scope. With room under the bound, both survive.
  const unverified = [
    {
      kind: "missing-context" as const,
      question: "does the caller handle an empty plan?",
      path: STORE,
    },
    {
      kind: "missing-context" as const,
      question: "does the caller retry the write?",
      path: `${STORE}.retry`,
    },
  ];
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "concerns" }) }),
    packetResult(1, { answer: answer({ verdict: "incomplete", unverified }) }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn, async () => completenessAnswers([0.1, 0.9])),
    PLAN,
    answers,
  );
  assert.equal(result.followUps.length, 3);
  assert.deepEqual(
    result.followUps.map((f) => f.source),
    [1, 1, 0],
  );
  // The escalation reached the merge: only the bound, not the order,
  // could have removed it.
  const escalation = result.followUps.find((f) => f.source === 0);
  assert.ok(escalation, "the escalation is in the merged list");
  assert.deepEqual(escalation?.ranges, DISPATCH_PACKET.ranges);
});

// --- the coverage report --------------------------------------------------

test("the contracts no packet answered are named", async () => {
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "concerns", findings: [] }) }),
    packetResult(1, { failed: true, reason: "the packet's call failed" }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    answers,
  );
  assert.deepEqual(result.uncoveredContracts, ["the session write path"]);
});

test("a packet that answered 'clear' has answered", async () => {
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "clear" }) }),
    packetResult(1, { answer: answer({ verdict: "clear" }) }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    answers,
  );
  assert.deepEqual(result.uncoveredContracts, []);
});

// --- fail-open ------------------------------------------------------------

test("a failed call keeps every finding and still reports the coverage", async () => {
  const failing = async () => {
    throw new Error("the provider is down");
  };
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "concerns", findings: ANSWERS[0]?.answer.findings ?? [] }) }),
    packetResult(1, { failed: true, reason: "the packet's call failed" }),
  ];
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(failing),
    PLAN,
    answers,
  );
  assert.equal(result.degraded, true);
  assert.equal(result.findings.length, 1);
  assert.equal(result.summary.length, 1);
  assert.deepEqual(result.dropped, []);
  assert.deepEqual(result.uncoveredContracts, ["the session write path"]);
});

test("a malformed answer keeps every finding", async () => {
  const call = fakeCall("I could not decide, sorry.");
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    ANSWERS,
  );
  assert.equal(result.degraded, true);
  assert.equal(result.findings.length, 2);
  assert.deepEqual(result.dropped, []);
});

test("a reply with no findings array is malformed and keeps every finding", () => {
  const parsed = parseOrchestratorAnswer(JSON.stringify({ verdicts: [] }));
  assert.equal(parsed.malformed, true);
  assert.equal(parsed.verdicts.size, 0);
});

test("a reply with an empty findings array is readable and keeps every finding", () => {
  const parsed = parseOrchestratorAnswer(JSON.stringify({ findings: [] }));
  assert.equal(parsed.malformed, false);
  assert.equal(parsed.verdicts.size, 0);
});

test("a missing answer leaves the review usable", async () => {
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    [],
  );
  assert.equal(result.findings.length, 0);
  assert.deepEqual(result.uncoveredContracts, [
    "the review dispatch pipeline",
    "the session write path",
  ]);
  // Nothing to judge: no call was made.
  assert.equal(call.calls.length, 0);
});

// --- the bounds -----------------------------------------------------------

test("the findings keep the pool's reading order", async () => {
  const call = fakeCall(
    JSON.stringify({
      findings: [
        { id: "f0", verdict: "confirmed", placement: "summary", reason: "real, but not worth a comment" },
        { id: "f1", verdict: "confirmed", placement: "inline", reason: "would survive an honest disagreement" },
      ],
    }),
  );
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    ANSWERS,
  );
  // The inline set reads first, but the findings list keeps the plan's
  // order: the reconciler reads their relative order.
  assert.deepEqual(
    result.findings.map((f) => f.id),
    ["packet-0-0", "packet-1-0"],
  );
  assert.deepEqual(
    result.inline.map((f) => f.id),
    ["packet-1-0"],
  );
});

test("a finding past the call's bound is kept, not dropped", async () => {
  const findings = Array.from({ length: ORCHESTRATOR_MAX_FINDINGS + 1 }, (_unused, index) =>
    finding({
      id: `packet-0-${index}`,
      severity: "optional",
      title: `finding number ${index}`,
      path: WORKFLOW,
      line: 10 + index,
    }),
  );
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "concerns", findings }) }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    answers,
  );
  // Every finding survived: the one past the bound was never read, so it
  // was never judged, so it was kept.
  assert.equal(result.findings.length, findings.length);
  assert.deepEqual(result.dropped, []);
  const last = result.decisions.find((d) => d.id === "packet-0-60");
  assert.equal(last?.action, "summary");
  assert.equal(last?.unjudged, true);
});

test("the inline set is bounded, and the overflow stays in the summary", async () => {
  const findings = Array.from({ length: ORCHESTRATOR_MAX_INLINE + 3 }, (_unused, index) =>
    finding({
      id: `f${index}`,
      severity: "optional",
      title: `finding number ${index}`,
      path: WORKFLOW,
      line: 10 + index,
    }),
  );
  const answers: PacketResult[] = [
    packetResult(0, { answer: answer({ verdict: "concerns", findings }) }),
  ];
  const call = fakeCall(
    JSON.stringify({
      findings: findings.map((f) => ({
        id: `f${Number(f.id.slice(1))}`,
        verdict: "confirmed",
        placement: "inline",
      })),
    }),
  );
  const result = await runAnswerOrchestrator(
    baseCtx,
    makeDeps(call.fn),
    PLAN,
    answers,
  );
  assert.equal(result.inline.length, ORCHESTRATOR_MAX_INLINE);
  assert.equal(result.summary.length, 3);
  // Every finding survived.
  assert.equal(result.findings.length, findings.length);
});

// --- the stage ------------------------------------------------------------

test("the stage hands the findings to the mechanical kill filter, it does not replace it", async () => {
  const orphan = finding({
    id: "orphan",
    title: "a cross-cutting observation",
    body: "the module boundary is wrong in a way that spans the whole run.",
  });
  const answers: PacketResult[] = [
    packetResult(0, {
      answer: answer({
        verdict: "concerns",
        findings: [orphan, ANSWERS[0]?.answer.findings?.[0] as Finding],
      }),
    }),
  ];
  const call = fakeCall(JSON.stringify({ findings: [] }));
  const state: State = { packetResults: answers };
  const result = await orchestratorSubStage(
    baseCtx,
    makeDeps(call.fn),
    {},
    state,
    PLAN,
  );

  assert.equal(result.findings.length, 2);
  assert.equal(state.findings?.length, 2);
  assert.ok(state.orchestrator, "the orchestrator result rides on the state");

  // The kill filter still runs over what the orchestrator handed it:
  // the orphan has no path:line and dies there, not in the orchestrator.
  const gate = killFilter(state.findings ?? []);
  assert.equal(gate.rejected.length, 1);
  assert.equal(gate.rejected[0]?.reject_stage, "kill_filter.no_anchor");
  assert.equal(gate.findings.length, 1);
});

test("the stage logs how many packets scored incomplete", async () => {
  // The count is the score's only record in the run log: a renamed
  // field would leave it at zero and nothing would notice.
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const deps = makeDeps(
    fakeCall(JSON.stringify({ findings: [] })).fn,
    async () => completenessAnswers([0.1, 0.9]),
  );
  deps.log = (stage, msg, extra) => {
    logs.push({ stage, msg, extra });
  };
  const state: State = { packetResults: ANSWERS };
  await orchestratorSubStage(baseCtx, deps, {}, state, PLAN);

  const row = logs.find(
    (l) => l.stage === "orchestrator" && l.msg === "the packets' answers were adjudicated",
  );
  assert.ok(row, "the orchestrator stage is logged");
  assert.equal(row?.extra?.["completeness_incomplete"], 1);
  // The other counts still describe the same result.
  assert.equal(row?.extra?.["findings"], 2);
  assert.equal(row?.extra?.["follow_ups"], 1);
});

test("the stage uses the test seam", async () => {
  const state: State = { packetResults: ANSWERS };
  const result = await orchestratorSubStage(
    baseCtx,
    makeDeps(null),
    {
      runAnswerOrchestrator: async () => ({
        findings: [],
        inline: [],
        summary: [],
        dropped: [],
        decisions: [],
        followUps: [],
        completeness: [],
        uncoveredContracts: ["the session write path"],
        degraded: false,
        telemetry: null,
      }),
    },
    state,
    PLAN,
  );
  assert.deepEqual(result.uncoveredContracts, ["the session write path"]);
  assert.deepEqual(state.findings, []);
  assert.ok(state.orchestrator);
});

// --- the prompt builder ---------------------------------------------------

test("the prompt builder renders the plan and the answers", () => {
  const prompt = buildOrchestratorPrompt(PLAN, ANSWERS, []);
  assert.ok(prompt.includes("# The plan"));
  assert.ok(prompt.includes("# The answers"));
  assert.ok(prompt.includes("# Output"));
  assert.ok(prompt.includes("the review dispatch pipeline"));
});

test("the prompt asks for the shared verdict vocabulary", () => {
  const prompt = buildOrchestratorPrompt(PLAN, ANSWERS, []);
  for (const verdict of ["confirmed", "rejected", "revised"]) {
    assert.ok(prompt.includes(`\`${verdict}\``), `the verdict ${verdict} is missing`);
  }
  // The criteria are the validator's, read from their one owner.
  assert.ok(
    prompt.includes("It stands as reported. It would survive an honest 'I disagree'"),
    prompt,
  );
  assert.ok(prompt.includes("`placement`"), prompt);
});

test("the prompt carries the ground truth when there is one", () => {
  const entry: PoolEntry = {
    key: "f0",
    finding: finding({
      id: "packet-0-0",
      title: "the plan is never read",
      path: WORKFLOW,
      line: 12,
    }),
    packet: DISPATCH_PACKET,
    bundle: "behavior",
    question: "Does the code do what it claims, from input to output?",
  };
  const prompt = buildOrchestratorPrompt(
    PLAN,
    ANSWERS,
    [entry],
    new Map([["packet-0-0", "code at apps/runner/src/lib/workflow.ts:12\n> 12 | const plan = read();"]]),
  );
  assert.ok(prompt.includes("ground truth:"), prompt);
  assert.ok(prompt.includes("code at apps/runner/src/lib/workflow.ts:12"), prompt);
});

test("BOOP-1394: orchestrator preserves each finding's bundle question on a multi-bundle packet", async () => {
  const multiPacket: Packet = {
    index: 0,
    bundles: ["failure", "maintainability"],
    contracts: ["the review dispatch pipeline"],
    ranges: [{ path: WORKFLOW, start: 10, end: 24 }],
  };
  const multiPlan: Plan = {
    packets: [multiPacket],
    coverage: { changedRanges: 1, assignedRanges: 1, complete: true },
    ceiling: 8,
    ceilingExceeded: false,
  };
  const multiAnswers: PacketResult[] = [
    {
      index: 0,
      failed: false,
      malformed: false,
      reason: "",
      answer: {
        verdict: "concerns",
        rangesRead: [{ path: WORKFLOW, start: 10, end: 24 }],
        findings: [
          finding({
            id: "f-fail",
            expert: "failure",
            title: "swallowed error",
            path: WORKFLOW,
            line: 12,
            assignment: {
              packet: 0,
              bundle: "failure",
              question: "What can fail here, and does the failure stay visible to the caller?",
              contracts: ["the review dispatch pipeline"],
            },
          }),
          finding({
            id: "f-maint",
            expert: "maintainability",
            title: "tangled helper",
            path: WORKFLOW,
            line: 18,
            assignment: {
              packet: 0,
              bundle: "maintainability",
              question: "Will this still read clearly, and still be safe to change?",
              contracts: ["the review dispatch pipeline"],
            },
          }),
        ],
        unverified: [],
        nonIssues: [],
      },
    },
  ];

  let capturedPrompt = "";
  const deps = makeDeps(async (prompt: string) => {
    capturedPrompt = prompt;
    return {
      text: JSON.stringify({
        findings: [
          { id: "f0", verdict: "confirmed", placement: "inline", severity: "blocking" },
          { id: "f1", verdict: "confirmed", placement: "summary", severity: "optional" },
        ],
      }),
    };
  });
  const result = await runAnswerOrchestrator(
    baseCtx as unknown as Ctx,
    deps,
    multiPlan,
    multiAnswers,
  );

  // Plan renders both bundles and both questions; each finding names its bundle.
  assert.ok(capturedPrompt.includes("`failure`, `maintainability`"), capturedPrompt);
  assert.ok(capturedPrompt.includes("What can fail here"), capturedPrompt);
  assert.ok(capturedPrompt.includes("Will this still read clearly"), capturedPrompt);
  assert.ok(capturedPrompt.includes("bundle: `failure`"), capturedPrompt);
  assert.ok(capturedPrompt.includes("bundle: `maintainability`"), capturedPrompt);

  // Decisions carry each finding's own question.
  assert.equal(result.decisions.length, 2);
  assert.match(result.decisions[0]!.question, /What can fail here/);
  assert.match(result.decisions[1]!.question, /Will this still read clearly/);
});

test("BOOP-1394: buildFollowUps carries all packet bundles on multi-bundle packets and omits bundles on single-bundle packets", () => {
  const multiPacket: Packet = {
    index: 0,
    bundles: ["failure", "maintainability", "failure"],
    contracts: ["the review dispatch pipeline"],
    ranges: [{ path: WORKFLOW, start: 10, end: 24 }],
  };
  const singlePacket: Packet = {
    index: 1,
    bundles: ["behavior"],
    contracts: ["the session write path"],
    ranges: [{ path: WORKFLOW, start: 30, end: 40 }],
  };
  const plan: Plan = {
    packets: [multiPacket, singlePacket],
    coverage: { changedRanges: 2, assignedRanges: 2, complete: true },
    ceiling: 8,
    ceilingExceeded: false,
  };
  const results: PacketResult[] = [
    {
      index: 0,
      failed: false,
      malformed: false,
      reason: "",
      answer: {
        verdict: "incomplete",
        rangesRead: [],
        findings: [],
        unverified: [
          {
            kind: "missing-context",
            question: "Does retry backoff cap attempts?",
            path: WORKFLOW,
          },
        ],
        nonIssues: [],
      },
    },
    {
      index: 1,
      failed: false,
      malformed: false,
      reason: "",
      answer: {
        verdict: "incomplete",
        rangesRead: [],
        findings: [],
        unverified: [
          {
            kind: "missing-context",
            question: "Does session write guard concurrent updates?",
            path: WORKFLOW,
          },
        ],
        nonIssues: [],
      },
    },
  ];

  const followUps = buildFollowUps(plan, results);
  assert.equal(followUps.length, 2);
  assert.equal(followUps[0]!.bundle, "failure");
  assert.deepEqual(followUps[0]!.bundles, ["failure", "maintainability"]);
  assert.equal(followUps[1]!.bundle, "behavior");
  assert.equal(followUps[1]!.bundles, undefined);
});
