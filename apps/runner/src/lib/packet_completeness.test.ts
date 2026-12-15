// Tests for the packet completeness score (BOOP-1376).
//
// A packet answers one question about a slice of the change. The
// score says whether it finished. These tests pin the three
// properties the ticket owes:
//
//   1. The score reads the packet's own coverage of its own scope.
//   2. The score may only escalate: a packet that scores badly earns
//      ONE follow-up packet, and it never removes a finding.
//   3. Fail-open: a failed request, a missing answer and an unusable
//      answer all score nothing and escalate nothing.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildCompletenessQuestions,
  buildCompletenessState,
  completenessFollowUps,
  readCompletenessAnswer,
  scorePacketCompleteness,
  unreadRanges,
} from "./packet_completeness.ts";
import { emptyPacketAnswer } from "./packet_reader.ts";
import type {
  Ctx,
  Deps,
  FollowUpPacket,
  LensTelemetry,
  Packet,
  PacketAnswer,
  PacketResult,
  Plan,
} from "../types.ts";

// --- fixtures ------------------------------------------------------------

const WORKFLOW = "apps/runner/src/lib/workflow.ts";
const STORE = "apps/runner/src/lib/store.ts";

const BEHAVIOR_PACKET: Packet = {
  index: 0,
  bundles: ["behavior"],
  contracts: ["the review dispatch pipeline"],
  ranges: [
    { path: WORKFLOW, start: 11, end: 15 },
    { path: WORKFLOW, start: 40, end: 44 },
  ],
};

const FAILURE_PACKET: Packet = {
  index: 1,
  bundles: ["failure"],
  contracts: ["the session write path"],
  ranges: [{ path: STORE, start: 40, end: 44 }],
};

const PLAN: Plan = {
  packets: [BEHAVIOR_PACKET, FAILURE_PACKET],
  coverage: { changedRanges: 3, assignedRanges: 3, complete: true },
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
} as unknown as Ctx;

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

/** A packet that read its whole scope and raised nothing. */
const COMPLETE_ANSWER = packetResult(0, {
  answer: answer({
    verdict: "concerns",
    rangesRead: [...BEHAVIOR_PACKET.ranges],
  }),
});

/** A packet that read one of its two ranges and raised nothing. */
const PARTIAL_ANSWER = packetResult(0, {
  answer: answer({
    verdict: "concerns",
    rangesRead: [{ path: WORKFLOW, start: 11, end: 15 }],
  }),
});

function makeDeps(decide: unknown, over: Partial<Deps> = {}): Deps {
  return {
    env: { OPENROUTER_API_KEY: "test-key" },
    decide,
    log: () => {},
    errlog: () => {},
    ...over,
  } as unknown as Deps;
}

/** A served response with one noul answer per packet. */
function served(scores: number[]) {
  const answers: Record<string, unknown> = {};
  scores.forEach((noul, i) => {
    answers[`complete_${i}`] = { type: "noul", noul };
  });
  return {
    answers,
    model: "typesafe/jev-1.13-20260917",
    usage: { input_tokens: 10, output_tokens: 2 },
  };
}

// --- the state -----------------------------------------------------------

test("the state carries the packet's question, its scope and what it read", () => {
  const state = buildCompletenessState(PLAN, [PARTIAL_ANSWER]);
  assert.equal(state.packets.length, 1);
  const packet = state.packets[0]!;
  assert.equal(packet.index, 0);
  assert.equal(packet.bundle, "behavior");
  // The question is the catalog's, read through the registry's one owner.
  assert.match(packet.question, /Does the code do what it claims/);
  assert.deepEqual(packet.contracts, ["the review dispatch pipeline"]);
  assert.equal(packet.ranges.length, 2);
  assert.equal(packet.rangesRead.length, 1);
});

test("the state carries no findings, so a score cannot suppress one", () => {
  const state = buildCompletenessState(PLAN, [PARTIAL_ANSWER]);
  assert.equal(
    Object.keys(state.packets[0] ?? {}).includes("findings"),
    false,
    "the completeness state must not carry the findings",
  );
});

test("a packet that produced no answer is not scored", () => {
  const failed = packetResult(0, { failed: true, answer: answer() });
  const malformed = packetResult(1, { malformed: true, answer: answer() });
  const state = buildCompletenessState(PLAN, [failed, malformed]);
  assert.deepEqual(state.packets, []);
});

test("one question per packet, and the question asks about completeness", () => {
  const state = buildCompletenessState(PLAN, [PARTIAL_ANSWER]);
  const questions = buildCompletenessQuestions(state);
  assert.deepEqual(Object.keys(questions), ["complete_0"]);
  assert.equal(questions["complete_0"]?.type, "noul");
  assert.match(
    questions["complete_0"]?.instructions ?? "",
    /did the packet at `packets\[0\]` answer its question completely/,
  );
});

// --- reading the answer --------------------------------------------------

test("a score below the bar reads as incomplete, at or above it as complete", () => {
  const low = readCompletenessAnswer({ type: "noul", noul: 0.2 }, {});
  assert.equal(low.verdict, "incomplete");
  assert.equal(low.score, 0.2);
  assert.match(low.reason, /below the bar/);

  const high = readCompletenessAnswer({ type: "noul", noul: 0.9 }, {});
  assert.equal(high.verdict, "complete");
  assert.equal(high.score, 0.9);
});

test("an answer with no readable probability reads as unknown, not incomplete", () => {
  const unknown = readCompletenessAnswer(undefined, {});
  assert.equal(unknown.verdict, "unknown");
  assert.equal(unknown.score, null);
});

// --- the score -----------------------------------------------------------

test("the score reads the served answers", async () => {
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(async () => served([0.2])),
    PLAN,
    [PARTIAL_ANSWER],
  );
  assert.equal(scores.length, 1);
  assert.equal(scores[0]?.packet, 0);
  assert.equal(scores[0]?.verdict, "incomplete");
  assert.equal(scores[0]?.score, 0.2);
});

test("a served score records one decisions:packet_completeness lens row", async () => {
  // The row is the request's only trace in the decision cost
  // accounting: a dropped push leaves the request unaccounted for.
  const rows: LensTelemetry[] = [];
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(
      async () => ({
        answers: { complete_0: { type: "noul", noul: 0.2 } },
        model: "typesafe/jev-1.13-20260917",
        usage: { input_tokens: 10, output_tokens: 2, cost: 0.00002 },
      }),
      { decideLensTelemetry: rows } as Partial<Deps>,
    ),
    PLAN,
    [PARTIAL_ANSWER],
  );
  assert.equal(scores[0]?.verdict, "incomplete");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.lens, "decisions:packet_completeness");
  assert.equal(rows[0]!.costUsd, 0.00002);
});

test("a failed request scores nothing and escalates nothing", async () => {
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(async () => {
      throw new Error("503 upstream");
    }),
    PLAN,
    [PARTIAL_ANSWER],
  );
  assert.equal(scores.length, 1);
  assert.equal(scores[0]?.verdict, "unknown");
  assert.equal(scores[0]?.score, null);
  assert.match(scores[0]?.reason ?? "", /request failed/);
});

test("a missing answer scores nothing and escalates nothing", async () => {
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(async () => ({ answers: {}, model: "m", usage: { input_tokens: 0, output_tokens: 0 } })),
    PLAN,
    [PARTIAL_ANSWER],
  );
  assert.equal(scores[0]?.verdict, "unknown");
  assert.equal(scores[0]?.score, null);
});

test("an unusable answer scores nothing and escalates nothing", async () => {
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(async () => ({
      answers: { complete_0: { type: "choice", choice: "complete" } },
      model: "m",
      usage: { input_tokens: 0, output_tokens: 0 },
    })),
    PLAN,
    [PARTIAL_ANSWER],
  );
  assert.equal(scores[0]?.verdict, "unknown");
  assert.equal(scores[0]?.score, null);
});

test("the score is off when the decision switch is off", async () => {
  let called = false;
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(
      async () => {
        called = true;
        return served([0.1]);
      },
      { env: { BOOP_DECISION_PACKET_COMPLETENESS: "0" } } as Partial<Deps>,
    ),
    PLAN,
    [PARTIAL_ANSWER],
  );
  assert.equal(called, false, "no request is issued when the switch is off");
  assert.equal(scores[0]?.verdict, "unknown");
});

// --- the escalation ------------------------------------------------------

test("the unread ranges are the ones the packet owned and did not read", () => {
  const unread = unreadRanges(BEHAVIOR_PACKET, PARTIAL_ANSWER.answer);
  assert.deepEqual(unread, [{ path: WORKFLOW, start: 40, end: 44 }]);
  assert.deepEqual(
    unreadRanges(BEHAVIOR_PACKET, COMPLETE_ANSWER.answer),
    [],
    "a packet that read everything has no gap",
  );
});

test("a bad score earns one follow-up packet, scoped to the unread ranges", async () => {
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(async () => served([0.1])),
    PLAN,
    [PARTIAL_ANSWER],
  );
  const followUps = completenessFollowUps(PLAN, [PARTIAL_ANSWER], scores);
  assert.equal(followUps.length, 1);
  const followUp = followUps[0]!;
  assert.equal(followUp.source, 0);
  assert.equal(followUp.bundle, "behavior");
  assert.deepEqual(followUp.contracts, ["the review dispatch pipeline"]);
  assert.deepEqual(followUp.ranges, [{ path: WORKFLOW, start: 40, end: 44 }]);
  assert.match(followUp.question, /Does the code do what it claims/);
  assert.equal(followUp.kind, "missing-context");
});

test("a good score earns no follow-up", async () => {
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(async () => served([0.95])),
    PLAN,
    [COMPLETE_ANSWER],
  );
  assert.deepEqual(completenessFollowUps(PLAN, [COMPLETE_ANSWER], scores), []);
});

test("an unknown score earns no follow-up", async () => {
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(async () => {
      throw new Error("503 upstream");
    }),
    PLAN,
    [PARTIAL_ANSWER],
  );
  assert.deepEqual(completenessFollowUps(PLAN, [PARTIAL_ANSWER], scores), []);
});

test("a packet that read everything earns a follow-up over its own scope", async () => {
  // The model says it did not finish, so it is asked again over the
  // slice the plan already gave it. That slice is small: it is one
  // packet's scope.
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(async () => served([0.1])),
    PLAN,
    [COMPLETE_ANSWER],
  );
  assert.equal(scores[0]?.verdict, "incomplete");
  const followUps = completenessFollowUps(PLAN, [COMPLETE_ANSWER], scores);
  assert.equal(followUps.length, 1);
  assert.deepEqual(followUps[0]?.ranges, BEHAVIOR_PACKET.ranges);
  assert.match(followUps[0]?.needed ?? "", /did not finish its question/);
});

test("a packet that already earned a follow-up keeps that one", async () => {
  const scores = await scorePacketCompleteness(
    baseCtx,
    makeDeps(async () => served([0.1])),
    PLAN,
    [PARTIAL_ANSWER],
  );
  const existing: FollowUpPacket[] = [
    {
      index: 0,
      source: 0,
      kind: "external-fact",
      question: "what does the upstream service do on timeout?",
      needed: "the upstream service's timeout behaviour",
      bundle: "behavior",
      contracts: ["the review dispatch pipeline"],
      ranges: [],
      merged: 1,
    },
  ];
  const followUps = completenessFollowUps(PLAN, [PARTIAL_ANSWER], scores, existing);
  assert.deepEqual(followUps, [], "one follow-up per packet, not two");
});

test("BOOP-1394: completeness state includes every bundle and question a multi-bundle packet asked", () => {
  const multiPlan: Plan = {
    packets: [
      {
        index: 0,
        bundles: ["failure", "maintainability"],
        contracts: ["the review dispatch pipeline"],
        ranges: BEHAVIOR_PACKET.ranges,
      },
    ],
    coverage: { changedRanges: 2, assignedRanges: 2, complete: true },
    ceiling: 8,
    ceilingExceeded: false,
  };
  const state = buildCompletenessState(multiPlan, [COMPLETE_ANSWER]);
  assert.equal(state.packets.length, 1);
  assert.equal(state.packets[0]!.bundle, "failure");
  assert.deepEqual(state.packets[0]!.bundles, ["failure", "maintainability"]);
  assert.match(state.packets[0]!.question, /What can fail here/);
  assert.match(state.packets[0]!.question, /Will this still read clearly/);

  const questions = buildCompletenessQuestions(state);
  assert.match(
    questions["complete_0"]?.instructions ?? "",
    /answer all of its questions completely/,
  );

  const followUps = completenessFollowUps(
    multiPlan,
    [PARTIAL_ANSWER],
    [
      {
        packet: 0,
        bundle: "failure",
        question: state.packets[0]!.question,
        score: 0.2,
        verdict: "incomplete",
        reason: "below the bar",
      },
    ],
  );
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0]!.bundle, "failure");
  assert.deepEqual(followUps[0]!.bundles, ["failure", "maintainability"]);

  // Single-bundle follow-up carries only `bundle` and omits `bundles`.
  const singleFollowUps = completenessFollowUps(
    PLAN,
    [PARTIAL_ANSWER],
    [
      {
        packet: 0,
        bundle: "behavior",
        question: "q",
        score: 0.2,
        verdict: "incomplete",
        reason: "below the bar",
      },
    ],
  );
  assert.equal(singleFollowUps.length, 1);
  assert.equal(singleFollowUps[0]!.bundle, "behavior");
  assert.equal(singleFollowUps[0]!.bundles, undefined);
});

test("BOOP-1396: a deletion-only packet carries deletions in completeness state and earns a follow-up when incomplete", () => {
  const deletionPacket: Packet = {
    index: 0,
    bundles: ["failure"],
    contracts: ["legacy teardown"],
    ranges: [],
    deletions: [
      { path: "src/legacy.ts", oldStart: 1, oldEnd: 20, deletedFile: true },
    ],
  };
  const deletionPlan: Plan = {
    packets: [deletionPacket],
    coverage: {
      changedRanges: 0,
      assignedRanges: 0,
      deletedRanges: 1,
      assignedDeletedRanges: 1,
      complete: true,
    },
    ceiling: 8,
    ceilingExceeded: false,
  };
  const deletionAnswer = packetResult(0, {
    answer: answer({ verdict: "incomplete", rangesRead: [] }),
  });

  const state = buildCompletenessState(deletionPlan, [deletionAnswer]);
  assert.equal(state.packets.length, 1);
  assert.deepEqual(state.packets[0]!.deletions, deletionPacket.deletions);

  const questions = buildCompletenessQuestions(state);
  assert.match(
    questions["complete_0"]?.instructions ?? "",
    /every range and deletion it owned/,
  );

  const followUps = completenessFollowUps(
    deletionPlan,
    [deletionAnswer],
    [
      {
        packet: 0,
        bundle: "failure",
        question: state.packets[0]!.question,
        score: 0.2,
        verdict: "incomplete",
        reason: "below the bar",
      },
    ],
  );
  assert.equal(followUps.length, 1);
  assert.deepEqual(followUps[0]!.ranges, []);
  assert.deepEqual(followUps[0]!.deletions, deletionPacket.deletions);
  assert.match(followUps[0]!.needed ?? "", /deletion scope/);
});
