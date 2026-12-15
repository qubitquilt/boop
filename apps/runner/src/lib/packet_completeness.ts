// The packet completeness score (BOOP-1376).
//
// A packet answers ONE question about a slice of the change. It can
// answer it badly: it can leave part of its scope unread, or raise a
// concern it could not settle. Nothing read that.
//
// This module scores each packet's answer and turns a bad score into
// ONE follow-up packet. It never touches a finding. That asymmetry
// is the ticket's: a score that could suppress findings would be the
// wrong instrument, so the score's only power is to ask for more
// work. A packet that scored badly still contributes every finding it
// produced.
//
// The score is one Decisions API request carrying one noul question
// per packet, asked against the packet's own answer: its question,
// its scope, the ranges it says it read, and the concerns it raised.
// The client and the policy are the existing ones
// (`decisions/client.ts`, `decisions/policy.ts`); the decision name
// is the new one the policy table carries.
//
// Fail-open on every path: a failed request, a missing answer and an
// unusable answer all score nothing and escalate nothing. The shape
// is the adversary's. A score the runner cannot read says nothing
// about the packet, and a packet nothing is said about earns no
// extra work.

import { decisionLensRow, resolveDecider } from "./decisions/client.ts";
import {
  answerProbability,
  isDecisionEnabled,
  minConfidenceFor,
} from "./decisions/policy.ts";
import type {
  DecisionQuestion,
  DecisionsResponse,
  NoulAnswer,
} from "./decisions/types.ts";
import { normalizePacketBundles, packetQuestions } from "./experts/registry.ts";
import { rangeKey } from "../types.ts";
import type {
  Ctx,
  Deps,
  FollowUpPacket,
  Packet,
  PacketAnswer,
  PacketDeletion,
  PacketRange,
  PacketResult,
  Plan,
} from "../types.ts";

/**
 * CompletenessVerdict is what the score says about a packet's answer.
 *
 * - "complete": the packet answered its question.
 * - "incomplete": it did not, and it earns a follow-up.
 * - "unknown": the score could not be read. The packet earns
 *   nothing: an unreadable score is not a verdict.
 */
export type CompletenessVerdict = "complete" | "incomplete" | "unknown";

/**
 * PacketCompleteness is one packet's completeness score.
 */
export type PacketCompleteness = {
  /** The packet's index in the plan. */
  packet: number;
  /** The concern bundle the packet was reviewed under. */
  bundle: string;
  /** The question the packet was asked. */
  question: string;
  /**
   * The probability the packet's answer is complete. Null when the
   * answer carried no readable probability.
   */
  score: number | null;
  /** What the score says. */
  verdict: CompletenessVerdict;
  /** Why, for the run log. Empty when the score was read. */
  reason: string;
};

/**
 * The state every question in the request is evaluated against: the
 * packets that answered, and what each of them answered.
 *
 * The findings are NOT here. A completeness score that could see the
 * findings could suppress them, and the ticket forbids that. The
 * score reads the packet's own coverage of its own scope.
 */
export type CompletenessState = {
  packets: Array<{
    index: number;
    bundle: string;
    /** All concern bundles the packet was asked about, in order (BOOP-1394). */
    bundles: string[];
    question: string;
    contracts: string[];
    /** The ranges the packet owned. */
    ranges: PacketRange[];
    /** Pure deletions and deleted files the packet owned, when present (BOOP-1396). */
    deletions?: PacketDeletion[];
    /** The ranges the packet says it read. */
    rangesRead: PacketRange[];
    /** The concerns the packet could not settle. */
    unverified: Array<{
      kind: string;
      question: string;
      needed?: string;
    }>;
  }>;
};

/**
 * producedAnswer says whether a packet produced an answer at all.
 *
 * A failed call and a reply that could not be parsed both leave the
 * packet with no answer, and an absent answer is not an incomplete
 * answer: it says nothing about the packet's coverage. Those packets
 * are the orchestrator's uncovered contracts (#1375), not this
 * score's business.
 */
function producedAnswer(result: PacketResult | undefined): boolean {
  if (!result) return false;
  return !result.failed && !result.malformed;
}

/**
 * packetQuestion is the question (or questions) a packet was asked.
 *
 * Read through the registry's one owner (`packetQuestions`), so the
 * score asks about every concern bundle's question the packet was
 * asked (BOOP-1394).
 */
function packetQuestion(packet: Packet): string {
  return packetQuestions(packet.bundles ?? []);
}

/**
 * buildCompletenessState is the state the request is evaluated
 * against.
 */
export function buildCompletenessState(
  plan: Plan,
  answers: PacketResult[],
): CompletenessState {
  const byIndex = new Map<number, PacketResult>();
  for (const result of answers ?? []) {
    if (result) byIndex.set(result.index, result);
  }
  const packets: CompletenessState["packets"] = [];
  for (const packet of plan?.packets ?? []) {
    const result = byIndex.get(packet.index);
    if (!producedAnswer(result)) continue;
    const answer = result?.answer as PacketAnswer;
    const bundles = normalizePacketBundles(packet.bundles);
    const deletions = [...(packet.deletions ?? [])];
    packets.push({
      index: packet.index,
      bundle: bundles[0] ?? "",
      bundles,
      question: packetQuestion(packet),
      contracts: [...packet.contracts],
      ranges: [...packet.ranges],
      ...(deletions.length > 0 ? { deletions } : {}),
      rangesRead: [...answer.rangesRead],
      unverified: (answer.unverified ?? []).map((concern) => ({
        kind: concern.kind,
        question: concern.question,
        ...(concern.needed ? { needed: concern.needed } : {}),
      })),
    });
  }
  return { packets };
}

/**
 * buildCompletenessQuestions is one noul question per packet.
 *
 * The question asks the model to reason first, the way the other
 * reasoning questions in this runner do: a verdict the model commits
 * to before it says whether the packet finished its scope is the
 * failure this ordering removes.
 */
export function buildCompletenessQuestions(
  state: CompletenessState,
): Record<string, DecisionQuestion> {
  const questions: Record<string, DecisionQuestion> = {};
  state.packets.forEach((packet, index) => {
    const multiQuestion = packet.bundles.length > 1;
    const hasDeletions = (packet.deletions?.length ?? 0) > 0;
    const promptSubject = multiQuestion
      ? "all of its questions"
      : "its question";
    const scopeNoun = hasDeletions ? "every range and deletion" : "every range";
    questions[`complete_${index}`] = {
      type: "noul",
      instructions:
        `Reason first: did the packet at \`packets[${index}]\` answer ${promptSubject} completely? ` +
        `It is complete when it read ${scopeNoun} it owned and settled every concern it raised` +
        (multiQuestion ? ` across all of its concern bundles.` : `.`) +
        ` It is incomplete when it left part of its scope unread, or raised a concern it could not settle. ` +
        `A packet that found nothing is complete when it read its whole scope and raised no concern.`,
    };
  });
  return questions;
}

/**
 * readCompletenessAnswer reads one packet's score.
 *
 * The threshold's polarity is inverted here: the answer is the
 * probability that the packet WAS complete, so a score BELOW the bar
 * is the one that escalates. A missing or unreadable probability is
 * "unknown", not "incomplete" — the runner escalates on a score it
 * read, and stays quiet on one it did not.
 */
export function readCompletenessAnswer(
  answer: NoulAnswer | undefined,
  env: Record<string, string | undefined>,
): { score: number | null; verdict: CompletenessVerdict; reason: string } {
  const probability = answerProbability(answer);
  if (probability === null) {
    return {
      score: null,
      verdict: "unknown",
      reason: "the answer carried no usable signal",
    };
  }
  const bar = minConfidenceFor("packet_completeness", env);
  if (probability >= bar) {
    return { score: probability, verdict: "complete", reason: "" };
  }
  return {
    score: probability,
    verdict: "incomplete",
    reason: `the packet's answer scored ${probability.toFixed(2)}, below the bar of ${bar}`,
  };
}

/**
 * scorePacketCompleteness scores every packet that answered.
 *
 * One request, one noul question per packet. Fail-open: a failed
 * request, a missing answer and an unusable answer all leave the
 * packet's score unknown, and an unknown score escalates nothing.
 */
export async function scorePacketCompleteness(
  ctx: Ctx,
  deps: Deps,
  plan: Plan,
  answers: PacketResult[],
): Promise<PacketCompleteness[]> {
  const state = buildCompletenessState(plan, answers);
  if (state.packets.length === 0) return [];
  const env = deps.env ?? {};
  const packets = state.packets;

  const scored = (verdict: CompletenessVerdict, reason: string): PacketCompleteness[] =>
    packets.map((packet) => ({
      packet: packet.index,
      bundle: packet.bundle,
      question: packet.question,
      score: null,
      verdict,
      reason,
    }));

  if (!isDecisionEnabled("packet_completeness", env)) {
    deps.log?.("completeness", "the completeness score is off; no packet earns a follow-up", {});
    return scored("unknown", "the completeness decision is off");
  }

  let response: DecisionsResponse;
  try {
    const decide = await resolveDecider(
      deps,
      { model: ctx.decisionModel ?? null, sessionId: ctx.jobName ?? null },
      deps.fetch,
    );
    response = await decide(
      { state, questions: buildCompletenessQuestions(state) },
      { env, log: deps.log, decisionName: "packet_completeness" },
    );
  } catch (err) {
    deps.log?.("completeness", "the completeness request failed; no packet earns a follow-up", {
      err: String(err instanceof Error ? err.message : err),
    });
    return scored("unknown", "the completeness request failed");
  }
  deps.decideLensTelemetry?.push(decisionLensRow("packet_completeness", response));

  return packets.map((packet, index) => {
    const answer = response.answers[`complete_${index}`];
    const reading = readCompletenessAnswer(
      answer?.type === "noul" ? answer : undefined,
      env,
    );
    return {
      packet: packet.index,
      bundle: packet.bundle,
      question: packet.question,
      score: reading.score,
      verdict: reading.verdict,
      reason: reading.reason,
    };
  });
}

/**
 * unreadRanges are the ranges a packet owned and did not read.
 *
 * The comparison is over the range keys, so the same range reported
 * twice counts once and a range the packet never owned is not its
 * gap.
 */
export function unreadRanges(packet: Packet, answer: PacketAnswer): PacketRange[] {
  const read = new Set(
    (answer?.rangesRead ?? []).map((r) => rangeKey(r.path, r.start, r.end)),
  );
  return packet.ranges.filter((r) => !read.has(rangeKey(r.path, r.start, r.end)));
}

/**
 * completenessFollowUps turns a bad score into a follow-up packet.
 *
 * Three rules shape the result.
 *
 *   1. One follow-up per packet. A packet that already earned one
 *      from a typed concern keeps it: the concern's follow-up is
 *      scoped by what the concern needs, which is more precise than
 *      this one.
 *   2. The follow-up covers the scope the packet did not read when
 *      there is one, and the packet's own scope when there is not.
 *      Either way the scope is the packet's, so the follow-up is one
 *      cheap extra pass over a slice the plan already assigned.
 *   3. It never touches a finding. This function returns follow-up
 *      packets and nothing else, so no finding can be removed by a
 *      score.
 */
export function completenessFollowUps(
  plan: Plan,
  answers: PacketResult[],
  scores: readonly PacketCompleteness[],
  existing: readonly FollowUpPacket[] = [],
): FollowUpPacket[] {
  const byIndex = new Map<number, PacketResult>();
  for (const result of answers ?? []) {
    if (result) byIndex.set(result.index, result);
  }
  const claimed = new Set(existing.map((f) => f.source));
  const out: FollowUpPacket[] = [];
  for (const score of scores ?? []) {
    if (score.verdict !== "incomplete") continue;
    const packet = (plan?.packets ?? []).find((p) => p.index === score.packet);
    if (!packet) continue;
    if (claimed.has(packet.index)) continue;
    const result = byIndex.get(packet.index);
    if (!producedAnswer(result)) continue;
    const unread = unreadRanges(packet, result?.answer as PacketAnswer);
    // The gap is the cheapest scope. A packet that read everything and
    // still scored badly is re-asked over its own scope: the model says
    // it did not finish, and the packet's scope is one slice.
    const scope = unread.length > 0 ? unread : [...packet.ranges];
    const deletionScope = [...(packet.deletions ?? [])];
    if (scope.length === 0 && deletionScope.length === 0) continue;
    claimed.add(packet.index);
    const bundles = normalizePacketBundles(packet.bundles);
    out.push({
      index: out.length,
      source: packet.index,
      kind: "missing-context",
      question: score.question,
      needed:
        unread.length > 0
          ? `the ranges the packet did not read: ${unread
              .map((r) => `\`${r.path}:${r.start}-${r.end}\``)
              .join(", ")}`
          : scope.length === 0 && deletionScope.length > 0
            ? "the packet's own deletion scope: the packet did not finish its question"
            : "the packet's own scope: the packet did not finish its question",
      bundle: bundles[0] ?? "",
      ...(bundles.length > 1 ? { bundles } : {}),
      contracts: [...packet.contracts],
      ranges: scope,
      ...(deletionScope.length > 0 ? { deletions: deletionScope } : {}),
      merged: 1,
    });
  }
  return out;
}
