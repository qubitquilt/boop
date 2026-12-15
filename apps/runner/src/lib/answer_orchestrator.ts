// The answer orchestrator (BOOP-1375).
//
// Packets answer; nothing read the answers. This module is the reader:
// ONE call that takes the plan and every packet's answer and returns
// the review's decisions.
//
// The plan (#1373) says what to read. The packets (#1374) say what they
// found. Two packets that touched the same contract can report the same
// defect, and a packet that could not settle a concern says so instead
// of guessing. Somebody has to reconcile the answers before the
// narrator sees anything, and that somebody is this module.
//
// Five rules shape the result.
//
//   1. The asymmetry governs. Keeping a wrong comment costs the author a
//      few seconds; dropping a right one destroys a finding silently.
//      So a finding the orchestrator could not judge is KEPT (it stays
//      in the summary), and every drop carries a recorded reason.
//
//   2. The verdict vocabulary is the validator's, unchanged:
//      `confirmed`, `rejected`, `revised`, read from their one owner
//      (`validate.ts`'s criteria). The orchestrator does not invent a
//      parallel vocabulary — a rejection means the same thing wherever
//      it happens. The placement (inline or summary) is the review's
//      own, not a verdict. The adjudication reads the ground truth
//      (`evidence.ts`), so a rejection has something to stand on.
//
//   3. The mechanical kill filter still runs. The orchestrator feeds it;
//      it does not replace it. Nothing here drops a finding for having
//      no path:line or a short body — that gate is `kill_filter.ts`'s,
//      and the orchestrator's findings flow into it unchanged.
//
//   4. Fail-open. A failed call, a malformed answer, and a missing
//      answer all yield a usable review: the findings you have. The
//      follow-ups and the coverage report are computed either way.
//
//   5. One follow-up per concern, bounded, and the question travels with
//      the decision. Two packets that touched the same contract can
//      raise the same unverified concern; the orchestrator collapses
//      them into one follow-up packet, and the number of follow-ups is
//      capped. A finding is judged against the concern bundle's
//      question its packet was asked, and that question rides on the
//      decision so the decision API (#1376) can ask the same question
//      without re-deriving the packet.
//
//   6. The completeness score only escalates (BOOP-1376). A packet that
//      answered its question badly earns ONE follow-up packet. The
//      score is a separate Decisions API request that runs BESIDE this
//      call, not inside it, and it never removes a finding: the
//      findings this module returns are the same set with and without
//      it.
//
// The stage is NOT on the review's path yet: #1377 does the cutover.
// Nothing here writes to the review: the decisions ride on the run's
// state.

import { buildTelemetry, callModel, stripOpenRouterPrefix } from "./openrouter.ts";
import { pickModel, pickTemperature } from "./agents_config.ts";
import { DEFAULT_EXPERT_TIMEOUT_MS } from "./config.ts";
import { safeJsonParse } from "./json_shape.ts";
import { looksLikeDiffRefusal } from "./walkthrough.ts";
import { buildEvidencePack } from "./evidence.ts";
import {
  completenessFollowUps,
  scorePacketCompleteness,
} from "./packet_completeness.ts";
import {
  bundleQuestionOrDefault,
  normalizePacketBundles,
  packetQuestions,
} from "./experts/registry.ts";
import { VERDICT_CRITERIA } from "./validate.ts";
import { SEVERITY_ORDER } from "../types.ts";
import type {
  Ctx,
  Deps,
  Finding,
  FollowUpPacket,
  OrchestratorAction,
  OrchestratorDecision,
  OrchestratorDrop,
  OrchestratorResult,
  OrchestratorVerdict,
  Packet,
  PacketRange,
  PacketResult,
  Plan,
  Severity,
  Telemetry,
} from "../types.ts";

// --- The bounds ------------------------------------------------------------

/**
 * ORCHESTRATOR_MAX_FINDINGS is how many findings the adjudication call
 * reads.
 *
 * A review that produced more findings than one prompt can carry has
 * findings this call cannot judge. The ones past the bound are KEPT
 * (never dropped): they go to the summary set unjudged, exactly like a
 * finding the call did not answer.
 */
export const ORCHESTRATOR_MAX_FINDINGS = 60;

/**
 * ORCHESTRATOR_MAX_BODY_CHARS is the body excerpt the call reads per
 * finding. The adjudication reads a claim, not a proof; the full body
 * stays in the findings artifact.
 */
export const ORCHESTRATOR_MAX_BODY_CHARS = 400;

/**
 * ORCHESTRATOR_MAX_INLINE bounds the inline set.
 *
 * The narrator's own guidance is to surface the most important findings
 * as line-specific comments, not every one of them. A finding past the
 * bound moves to the summary set: it is kept, never dropped.
 */
export const ORCHESTRATOR_MAX_INLINE = 8;

/**
 * ORCHESTRATOR_MAX_FOLLOW_UPS bounds the follow-up packets.
 *
 * A follow-up is a whole extra review pass, so the number of them is a
 * cost decision, not only a correctness one. Four covers the always-on
 * concerns of a typical plan without turning one review into two.
 */
export const ORCHESTRATOR_MAX_FOLLOW_UPS = 4;

/**
 * ORCHESTRATOR_MAX_NON_ISSUES bounds the non-issue lines the call
 * reads per packet. The non-issues are context (what the packet
 * checked and did not flag), not decisions.
 */
export const ORCHESTRATOR_MAX_NON_ISSUES = 5;

// --- The pool --------------------------------------------------------------

/**
 * PoolEntry is one finding, with the packet it came from and the
 * question it answers.
 */
export type PoolEntry = {
  /** The key the adjudication call names the finding by. */
  key: string;
  /** The finding, as the packet produced it. */
  finding: Finding;
  /** The packet that produced it. */
  packet: Packet;
  /** The concern bundle the packet was reviewed under. */
  bundle: string;
  /** The question the packet answered. */
  question: string;
  /**
   * The id of the finding another packet already reported, when this
   * one repeats it. Set on the repeat, absent on the survivor.
   */
  duplicateOf?: string;
};

/**
 * packetAnswered answers whether a packet produced an answer at all.
 *
 * A failed packet, a malformed reply, and a packet the dispatch never
 * heard back from all produced nothing. A packet that answered
 * "incomplete" but carried findings or concerns DID answer — it read
 * part of its scope and said what it could not settle. That difference
 * is what makes the uncovered-contract report mean anything.
 */
export function packetAnswered(result: PacketResult | undefined): boolean {
  if (!result) return false;
  if (result.failed || result.malformed) return false;
  const answer = result.answer;
  if (!answer) return false;
  if (answer.verdict === "clear" || answer.verdict === "concerns") return true;
  return (
    answer.findings.length > 0 ||
    answer.unverified.length > 0 ||
    answer.nonIssues.length > 0
  );
}

/**
 * indexResults indexes the packets' results by the packet they belong
 * to.
 */
function indexResults(answers: PacketResult[]): Map<number, PacketResult> {
  const byIndex = new Map<number, PacketResult>();
  for (const result of answers ?? []) {
    if (result) byIndex.set(result.index, result);
  }
  return byIndex;
}

/**
 * buildPool collects the findings every packet produced.
 *
 * The order is the plan's order: packet by packet, and inside a packet
 * the order the packet listed its findings. That order is the review's
 * reading order, and it is what the dedupe's "first one wins" rule
 * resolves against.
 */
function buildPool(plan: Plan, answers: PacketResult[]): PoolEntry[] {
  const resultsByIndex = indexResults(answers);
  const pool: PoolEntry[] = [];
  for (const packet of plan?.packets ?? []) {
    const result = resultsByIndex.get(packet.index);
    if (!packetAnswered(result)) continue;
    const defaultBundle = packet.bundles[0] ?? "";
    const defaultQuestion = bundleQuestionOrDefault(defaultBundle);
    for (const finding of result?.answer.findings ?? []) {
      if (!finding || !finding.id) continue;
      // BOOP-1394: on a multi-bundle packet, the finding carries the
      // specific bundle and question it answered so the orchestrator
      // judges each finding against its own question rather than only
      // the packet's primary bundle.
      const assignedBundle = finding.assignment?.bundle?.trim() ?? "";
      const bundle = assignedBundle !== "" ? assignedBundle : defaultBundle;
      const assignedQuestion = finding.assignment?.question?.trim() ?? "";
      const question =
        assignedQuestion !== ""
          ? assignedQuestion
          : assignedBundle !== ""
            ? bundleQuestionOrDefault(assignedBundle)
            : defaultQuestion;
      pool.push({ key: "", finding, packet, bundle, question });
    }
  }
  return pool;
}

/**
 * normalizeTitle is the title as a comparison key: lower-cased, with
 * the runs of whitespace collapsed to one space.
 */
function normalizeTitle(title: string): string {
  return (title || "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * findingKey is the identity of a finding across packets: the anchor
 * plus the title.
 *
 * The anchor alone is not enough: two different defects can share a
 * line, and collapsing them would destroy one of them. The title alone
 * is not enough either: the same wording can describe two defects in
 * different places. Both together are what "the same finding, reported
 * twice" means.
 *
 * A finding without an anchor is never collapsed: a cross-cutting
 * finding has no place to collide with, and the kill filter is the
 * gate that decides whether it survives at all.
 */
function findingKey(finding: Finding): string | null {
  if (!finding.path || !Number.isInteger(finding.line)) return null;
  return `${finding.path}\u0000${finding.line}\u0000${normalizeTitle(finding.title)}`;
}

/**
 * dedupeFindings collapses the findings two packets reported about the
 * same thing.
 *
 * The first one wins: it is the packet that read the range first, and
 * the review's reading order follows the plan. Every collapse carries
 * a reason, because a drop without one is not a drop.
 */
function dedupeFindings(pool: PoolEntry[]): PoolEntry[] {
  const seen = new Map<string, PoolEntry>();
  for (const entry of pool) {
    const key = findingKey(entry.finding);
    if (key === null) continue;
    const survivor = seen.get(key);
    if (!survivor) {
      seen.set(key, entry);
      continue;
    }
    entry.duplicateOf = survivor.finding.id;
  }
  return pool;
}

/**
 * uniqueFindingIds makes the findings' ids unique.
 *
 * A packet's finding carries the id the model wrote, and two packets
 * writing "finding-1" each would collide. The pipeline's `gather`
 * de-duplicates by id, so a collision would silently delete one of the
 * two findings — the exact silent destruction the asymmetry forbids.
 * The later finding keeps its id with a suffix, so both survive.
 */
function uniqueFindingIds(pool: PoolEntry[]): PoolEntry[] {
  const seen = new Set<string>();
  return pool.map((entry) => {
    const id = entry.finding.id;
    if (!seen.has(id)) {
      seen.add(id);
      return entry;
    }
    let n = 2;
    let candidate = `${id}-${n}`;
    while (seen.has(candidate)) {
      n += 1;
      candidate = `${id}-${n}`;
    }
    seen.add(candidate);
    return { ...entry, finding: { ...entry.finding, id: candidate } };
  });
}

// --- The follow-ups --------------------------------------------------------

/**
 * concernKey is the identity of an unverified concern across packets.
 *
 * Two packets that touched the same contract can ask the same question
 * about the same place. The question and the path say whether they are
 * the same concern; the line refines the place but does not split the
 * concern, because a packet that named no line named the same place as
 * one that named the file.
 */
function concernKey(question: string, path: string | undefined): string {
  return `${normalizeTitle(question)}\u0000${path ?? ""}`;
}

/**
 * followUpRanges is the scope the follow-up reads: the source packet's
 * ranges in the concern's path when the packet owned one, and the
 * packet's ranges otherwise.
 */
function followUpRanges(packet: Packet, path: string | undefined): PacketRange[] {
  if (!path) return [...packet.ranges];
  const inPath = packet.ranges.filter((range) => range.path === path);
  return inPath.length > 0 ? inPath : [...packet.ranges];
}

/**
 * buildFollowUps turns the packets' unverified concerns into bounded
 * follow-up packets.
 *
 * One concern becomes at most one follow-up: two packets that asked the
 * same question share one follow-up, and the count of them rides on it
 * (`merged`). The number of follow-ups is capped: a follow-up is a
 * whole extra review pass, so the bound is a cost decision as much as
 * a correctness one.
 *
 * The follow-ups are derived from the concerns themselves, not from the
 * adjudication call, so a failed call still leaves the run with the
 * work it could not settle.
 */
export function buildFollowUps(
  plan: Plan,
  answers: PacketResult[],
): FollowUpPacket[] {
  const resultsByIndex = indexResults(answers);
  const followUps: FollowUpPacket[] = [];
  const seen = new Map<string, FollowUpPacket>();
  for (const packet of plan?.packets ?? []) {
    const result = resultsByIndex.get(packet.index);
    if (!packetAnswered(result)) continue;
    for (const concern of result?.answer.unverified ?? []) {
      if (!concern || !concern.question) continue;
      const key = concernKey(concern.question, concern.path);
      const existing = seen.get(key);
      if (existing) {
        existing.merged += 1;
        continue;
      }
      if (followUps.length >= ORCHESTRATOR_MAX_FOLLOW_UPS) continue;
      const bundles = normalizePacketBundles(packet.bundles);
      const followUp: FollowUpPacket = {
        index: followUps.length,
        source: packet.index,
        kind: concern.kind,
        question: concern.question,
        ...(concern.path ? { path: concern.path } : {}),
        ...(Number.isInteger(concern.line) ? { line: concern.line } : {}),
        ...(concern.needed ? { needed: concern.needed } : {}),
        bundle: bundles[0] ?? "",
        ...(bundles.length > 1 ? { bundles } : {}),
        contracts: [...packet.contracts],
        ranges: followUpRanges(packet, concern.path),
        merged: 1,
      };
      followUps.push(followUp);
      seen.set(key, followUp);
    }
  }
  return followUps;
}

/**
 * uncoveredContracts names the contracts no packet answered.
 *
 * A packet that failed, replied with something unreadable, or never
 * replied leaves its contracts uncovered: the review says nothing about
 * them, and the coverage report has to say so rather than let the reader
 * assume the whole change set was reviewed.
 */
export function uncoveredContracts(
  plan: Plan,
  answers: PacketResult[],
): string[] {
  const resultsByIndex = indexResults(answers);
  const uncovered: string[] = [];
  for (const packet of plan?.packets ?? []) {
    if (packetAnswered(resultsByIndex.get(packet.index))) continue;
    for (const contract of packet.contracts ?? []) {
      if (!contract) continue;
      if (!uncovered.includes(contract)) uncovered.push(contract);
    }
  }
  return uncovered;
}

// --- The prompt ------------------------------------------------------------

/**
 * VERDICT_CRITERIA_LINES renders the shared verdict criteria as prompt
 * lines.
 *
 * The criteria are the validator's, read from their one owner
 * (`validate.ts`), so the orchestrator's rejections and the validator's
 * cannot drift apart: a rejection means the same thing wherever it
 * happens.
 */
const VERDICT_CRITERIA_LINES: string[] = Object.entries(VERDICT_CRITERIA).map(
  ([verdict, criteria]) => `  - \`${verdict}\`: ${criteria}`,
);

/**
 * buildOrchestratorPrompt asks the model to adjudicate the answers.
 *
 * The prompt carries the plan (which packet owned what, and the
 * question each packet answered), the answers themselves (the findings,
 * the verdict, the concerns the packet could not settle), and the
 * output spec. It carries nothing else: the orchestrator reads the
 * answers, not the diff.
 */
export function buildOrchestratorPrompt(
  plan: Plan,
  answers: PacketResult[],
  entries: PoolEntry[],
  groundTruth: Map<string, string> = new Map(),
): string {
  const resultsByIndex = indexResults(answers);
  return [
    "# Task",
    "",
    "You are adjudicating a set of review answers. The review was split",
    "into packets: each packet read its own changed ranges and answered",
    "its own concern's question. Two packets that touched the same",
    "contract can report the same defect, and a packet that could not",
    "settle a concern says so instead of guessing.",
    "",
    "Decide what the review says:",
    "",
    "- whether each finding stands as reported (confirmed), stands with",
    "  a different severity (revised), or does not belong (rejected),",
    "- and where a finding that stands goes: a line-specific comment",
    "  (inline) or the summary table (summary).",
    "",
    "# The plan",
    "",
    ...renderPlan(plan),
    "",
    "# The answers",
    "",
    ...renderAnswers(plan, resultsByIndex, entries, groundTruth),
    "",
    "# Rules",
    "",
    "- Judge every finding against the question its packet was asked. A",
    "  finding that answers a different question does not stand.",
    "- Use the verdicts `confirmed`, `rejected`, and `revised`, and read",
    "  them as the review's verdict vocabulary reads them:",
    ...VERDICT_CRITERIA_LINES,
    "- Reject a finding only when you can say why in one line: it repeats",
    "  another finding in this list, or it answers a question no packet",
    "  in this plan was asked.",
    "- Every rejection carries a reason. A finding you cannot judge is",
    "  kept: confirm it and put it in the summary.",
    "- `placement` says where a finding that stands goes: `inline` for",
    "  the ones that would survive an honest \"I disagree\" from the",
    "  author, `summary` for the rest.",
    "- Do not invent findings, and do not rewrite them.",
    "",
    "# Output",
    "",
    "Return a single JSON object and nothing else:",
    "",
    "```json",
    "{",
    '  "findings": [',
    "    {",
    '      "id": "f0",',
    '      "verdict": "confirmed | rejected | revised",',
    '      "placement": "inline | summary",',
    '      "severity": "blocking | follow-up | optional | info",',
    '      "reason": "one line; required for a rejection"',
    "    }",
    "  ]",
    "}",
    "```",
    "",
    "Answer for every finding listed above, using the id it carries.",
    "A finding you leave out is kept in the summary.",
  ].join("\n");
}

/**
 * renderPlan renders the plan: which packet owned which contracts, and
 * the question it answered.
 */
function renderPlan(plan: Plan): string[] {
  const packets = plan?.packets ?? [];
  if (packets.length === 0) return ["- (the plan has no packet)"];
  const lines: string[] = [];
  for (const packet of packets) {
    lines.push(`- packet ${packet.index}`);
    const bundles = (packet.bundles ?? []).filter((b) => b.trim() !== "");
    const bundleLabel =
      bundles.length > 0 ? bundles.map((b) => `\`${b}\``).join(", ") : "(none)";
    lines.push(`  - concern bundle: ${bundleLabel}`);
    lines.push(
      `  - contracts: ${
        packet.contracts.map((c) => `\`${c}\``).join(", ") || "(none)"
      }`,
    );
    lines.push(
      `  - ranges: ${
        packet.ranges
          .map((r) => `\`${r.path}:${r.start}-${r.end}\``)
          .join(", ") || "(none)"
      }`,
    );
    lines.push(
      `  - question: ${indent(
        packetQuestions(bundles),
        4,
      )}`,
    );
  }
  return lines;
}

/**
 * renderAnswers renders the packets' answers: the verdict, the
 * findings, and the concerns the packet could not settle.
 */
function renderAnswers(
  plan: Plan,
  resultsByIndex: Map<number, PacketResult>,
  entries: PoolEntry[],
  groundTruth: Map<string, string>,
): string[] {
  const packets = plan?.packets ?? [];
  if (packets.length === 0) return ["- (no packet answered)"];
  const lines: string[] = [];
  for (const packet of packets) {
    const result = resultsByIndex.get(packet.index);
    const mine = entries.filter((e) => e.packet.index === packet.index);
    lines.push(`## packet ${packet.index}`);
    if (!result) {
      lines.push("verdict: (no answer)");
      lines.push("findings: (none)");
      lines.push("");
      continue;
    }
    lines.push(`verdict: ${result.answer.verdict}`);
    if (mine.length === 0) {
      lines.push("findings: (none)");
    } else {
      lines.push("findings:");
      for (const entry of mine) {
        lines.push(...renderFinding(entry, groundTruth.get(entry.finding.id)));
      }
    }
    const unverified = result.answer.unverified ?? [];
    if (unverified.length === 0) {
      lines.push("unverified: (none)");
    } else {
      lines.push("unverified:");
      for (const concern of unverified) {
        lines.push(
          `- (${concern.kind}) ${concern.question}${
            concern.needed ? ` — needs: ${concern.needed}` : ""
          }`,
        );
      }
    }
    const nonIssues = result.answer.nonIssues ?? [];
    if (nonIssues.length > 0) {
      lines.push("checked and not flagged:");
      for (const nonIssue of nonIssues.slice(0, ORCHESTRATOR_MAX_NON_ISSUES)) {
        lines.push(`- ${nonIssue.check} — ${nonIssue.reason}`);
      }
    }
    lines.push("");
  }
  return lines;
}

/**
 * renderFinding renders one finding the call has to judge.
 *
 * The ground truth (the code at the claimed line, its imports, the
 * identifier mentions, the dependents) rides under the finding when
 * the extractor could build one. The shared verdict criteria judge a
 * finding against "the diff or ground truth", so a finding with no
 * ground truth is judged on its prose alone — and the criteria say
 * what that means: uncertainty is not a rejection.
 */
function renderFinding(entry: PoolEntry, groundTruth?: string): string[] {
  const finding = entry.finding;
  const anchor = finding.path
    ? `\`${finding.path}${Number.isInteger(finding.line) ? `:${finding.line}` : ""}\``
    : "(no location)";
  const multiBundle = (entry.packet.bundles ?? []).length > 1;
  const bundleTag =
    multiBundle && entry.bundle ? `, bundle: \`${entry.bundle}\`` : "";
  const lines = [
    `- [${entry.key}] (${finding.severity}${bundleTag}) ${anchor} — ${finding.title}`,
  ];
  const body = (finding.body || "").trim();
  if (body !== "") {
    lines.push(indent(body.slice(0, ORCHESTRATOR_MAX_BODY_CHARS), 2));
  }
  if (groundTruth && groundTruth.trim() !== "") {
    lines.push(indent("ground truth:", 2));
    lines.push(indent(groundTruth.trim(), 4));
  }
  return lines;
}

/**
 * indent indents every line of a block.
 */
function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => `${pad}${line}`)
    .join("\n");
}

// --- The answer ------------------------------------------------------------

/**
 * OrchestratorVerdictReading is one decision the model made.
 */
export type OrchestratorVerdictReading = {
  verdict: OrchestratorVerdict;
  severity: Severity | null;
  /** Where a standing finding goes: "inline" or "summary". */
  placement: OrchestratorAction;
  reason: string;
};

/**
 * ParsedOrchestratorAnswer is the model's reply, read.
 *
 * A reply that cannot be read is an empty set of decisions with
 * `malformed` set: every finding is then kept, which is the fail-open
 * contract.
 */
export type ParsedOrchestratorAnswer = {
  /** The verdicts, keyed by the finding key the prompt named. */
  verdicts: Map<string, OrchestratorVerdictReading>;
  /** True when the reply could not be read at all. */
  malformed: boolean;
  /** Why the reply could not be read. Empty when it could. */
  reason: string;
};

/**
 * parseOrchestratorAnswer reads the adjudication reply.
 *
 * The reply is one JSON object with a `findings` array. An entry that
 * names no finding, or an action outside the vocabulary, is IGNORED:
 * the finding it named was not judged, and an unjudged finding is kept.
 *
 * An empty `findings` array is a readable answer — the model judged
 * nothing — not a malformed one. Either way the findings are kept.
 */
export function parseOrchestratorAnswer(
  text: string | null | undefined,
): ParsedOrchestratorAnswer {
  const raw = (text || "").trim();
  if (!raw) {
    return {
      verdicts: new Map(),
      malformed: true,
      reason: "the orchestrator replied with nothing",
    };
  }
  if (looksLikeDiffRefusal(raw)) {
    return {
      verdicts: new Map(),
      malformed: true,
      reason: "the orchestrator replied with a refusal",
    };
  }
  const parsed = safeJsonParse<unknown>(raw, null);
  if (!isRecord(parsed)) {
    return {
      verdicts: new Map(),
      malformed: true,
      reason: "the orchestrator's reply was not a JSON object",
    };
  }
  const entries = parsed["findings"];
  if (!Array.isArray(entries)) {
    return {
      verdicts: new Map(),
      malformed: true,
      reason: "the orchestrator's reply carried no findings array",
    };
  }
  const verdicts = new Map<string, OrchestratorVerdictReading>();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const id = readText(entry["id"]);
    if (!id) continue;
    const verdict = readVerdict(entry["verdict"]);
    if (!verdict) continue;
    verdicts.set(id, {
      verdict,
      severity: readSeverity(entry["severity"]),
      placement: readPlacement(entry["placement"]),
      reason: readText(entry["reason"]),
    });
  }
  return { verdicts, malformed: false, reason: "" };
}

function readVerdict(value: unknown): OrchestratorVerdict | null {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (text === "confirmed" || text === "rejected" || text === "revised") {
    return text;
  }
  return null;
}

function readSeverity(value: unknown): Severity | null {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if ((SEVERITY_ORDER as readonly string[]).includes(text)) {
    return text as Severity;
  }
  return null;
}

/**
 * readPlacement reads where a standing finding goes.
 *
 * "inline" and "summary" are the review's two placements. Anything
 * else reads as "summary": a finding nobody placed stays in the
 * summary, which keeps it.
 */
function readPlacement(value: unknown): OrchestratorAction {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (text === "inline") return "inline";
  return "summary";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

// --- The call --------------------------------------------------------------

/**
 * callAdjudicator makes the one call the orchestrator makes.
 *
 * Fail-open by contract: a failed call is an empty set of decisions, so
 * every finding is kept. The call reads the answers, not the diff, so
 * it needs no tools.
 */
async function callAdjudicator(
  ctx: Ctx,
  deps: Deps,
  prompt: string,
): Promise<{ parsed: ParsedOrchestratorAnswer; telemetry: Telemetry | null }> {
  const callModelFn = deps.callOpenRouter || callModel;
  // The orchestrator rides the narrator's model slot: it is the run's
  // adjudicator, the same class of call as the narrator that reads what
  // the orchestrator decided. A new agent role would be a config change
  // the model routing does not know about yet.
  const model =
    (ctx.agentSettings ? pickModel(ctx.agentSettings, "narrator", ctx) : null) ||
    stripOpenRouterPrefix(ctx.openrouterModel);
  const temperature = ctx.agentSettings
    ? pickTemperature(ctx.agentSettings, "narrator")
    : null;
  try {
    const callResult = await callModelFn(prompt, {
      ...deps,
      model,
      stage: "orchestrate",
      timeoutMs: ctx.expertTimeoutMs || DEFAULT_EXPERT_TIMEOUT_MS,
      ...(typeof temperature === "number" ? { temperature } : {}),
    });
    const text = (callResult?.text || "").trim();
    return {
      parsed: parseOrchestratorAnswer(text),
      telemetry: buildTelemetry(callResult),
    };
  } catch (err) {
    deps.errlog?.("orchestrator", "the adjudication call failed; every finding is kept", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return {
      parsed: {
        verdicts: new Map(),
        malformed: true,
        reason: "the adjudication call failed",
      },
      telemetry: buildTelemetry(null, err),
    };
  }
}

// --- The result ------------------------------------------------------------

/**
 * runAnswerOrchestrator adjudicates the packets' answers.
 *
 * One call, one result. The result carries the deduped findings, the
 * inline set, the summary set, the dropped set (each drop with a
 * reason), the bounded follow-up packets, and the contracts no packet
 * answered.
 *
 * Fail-open on every path: a failed call, a malformed answer, and a
 * missing answer all yield a usable review.
 */
export async function runAnswerOrchestrator(
  ctx: Ctx,
  deps: Deps,
  plan: Plan,
  answers: PacketResult[],
): Promise<OrchestratorResult> {
  // The ids are made unique before the dedupe runs, so the decision
  // state never carries two findings under one id and the dedupe's
  // reason names the survivor's final id.
  const pool = dedupeFindings(uniqueFindingIds(buildPool(plan, answers)));
  const keptEntries = pool.filter((entry) => !entry.duplicateOf);
  const entries = withKeys(keptEntries);
  const concernFollowUps = buildFollowUps(plan, answers);
  const uncovered = uncoveredContracts(plan, answers);

  // BOOP-1376: the completeness score. It rides BESIDE this call, not
  // inside it: the score is a Decisions API question about the
  // packets' coverage of their own scope, and it runs whether the
  // adjudication below succeeded or not. Its only power is to add a
  // follow-up packet — it cannot remove a finding, and the findings
  // this function returns are the same set with or without it.
  const completeness = await scorePacketCompleteness(ctx, deps, plan, answers);
  const escalations = completenessFollowUps(
    plan,
    answers,
    completeness,
    concernFollowUps,
  );
  // The concern follow-ups come first: they are the packet's own
  // typed, routable work items, and their scope is more precise than
  // the escalation's. The bound is shared — a follow-up is a whole
  // extra review pass, so the count of them is a cost decision.
  const followUps = [...concernFollowUps, ...escalations]
    .slice(0, ORCHESTRATOR_MAX_FOLLOW_UPS)
    .map((followUp, index) => ({ ...followUp, index }));

  // The call reads a bounded number of findings. The ones past the
  // bound are kept, not judged: they go to the summary unjudged, the
  // same place a finding the call did not answer goes.
  const judgedCount = Math.min(entries.length, ORCHESTRATOR_MAX_FINDINGS);
  const judged = entries.slice(0, judgedCount);
  const beyond = new Set(entries.slice(judgedCount));

  // Nothing to judge: the call would only cost money. The result is the
  // same shape either way, so the caller does not have to ask.
  let parsed: ParsedOrchestratorAnswer = {
    verdicts: new Map(),
    malformed: false,
    reason: "",
  };
  let telemetry: Telemetry | null = null;
  if (judged.length > 0) {
    // The ground truth: the code at the claimed line, its imports, the
    // identifier mentions, the dependents. The shared verdict criteria
    // judge a finding against "the diff or ground truth", so the
    // adjudication reads the code, not only the claim. The pack is
    // best-effort and bounded by its own budget: a finding with no
    // pack is judged on its prose, and uncertainty is not a rejection.
    const groundTruth = await buildGroundTruth(judged, ctx, deps);
    const prompt = buildOrchestratorPrompt(plan, answers, judged, groundTruth);
    const call = await callAdjudicator(ctx, deps, prompt);
    parsed = call.parsed;
    telemetry = call.telemetry;
  }

  const decisions: OrchestratorDecision[] = [];
  const adjudicated: Array<{
    finding: Finding;
    action: OrchestratorAction;
    severity: Severity;
  }> = [];
  const dropped: OrchestratorDrop[] = [];

  // The decision state follows the pool's order: the reading order of
  // the review, whatever decided each finding.
  for (const entry of pool) {
    if (entry.duplicateOf) {
      // A repeat: the mechanical dedupe decided it, before the call.
      const reason = `the same finding as ${entry.duplicateOf}, which another packet reported first`;
      decisions.push({
        id: entry.finding.id,
        packet: entry.packet.index,
        bundle: entry.bundle,
        question: entry.question,
        verdict: "rejected",
        severity: entry.finding.severity,
        action: "drop",
        reason,
        unjudged: false,
      });
      dropped.push({
        finding: entry.finding,
        reason,
        cause: "duplicate",
      });
      continue;
    }
    if (beyond.has(entry)) {
      // Beyond the call's bound: never read, so never judged, so kept.
      decisions.push({
        id: entry.finding.id,
        packet: entry.packet.index,
        bundle: entry.bundle,
        question: entry.question,
        verdict: "confirmed",
        severity: entry.finding.severity,
        action: "summary",
        reason: `beyond the bound of ${ORCHESTRATOR_MAX_FINDINGS} findings the call reads; it was kept`,
        unjudged: true,
      });
      adjudicated.push({
        finding: entry.finding,
        action: "summary",
        severity: entry.finding.severity,
      });
      continue;
    }
    const reading = parsed.verdicts.get(entry.key);
    const read = readDecision(
      reading,
      parsed.malformed,
      parsed.reason,
      entry.finding.severity,
    );
    decisions.push({
      id: entry.finding.id,
      packet: entry.packet.index,
      bundle: entry.bundle,
      question: entry.question,
      verdict: read.verdict,
      severity: read.severity,
      action: read.action,
      reason: read.reason,
      unjudged: read.unjudged,
    });
    if (read.action === "drop") {
      dropped.push({
        finding: entry.finding,
        reason: read.reason,
        cause: "rejected",
      });
      continue;
    }
    // A revised severity replaces the packet's own. The finding keeps
    // its body: the orchestrator changes the label, not the claim.
    const finding =
      read.severity === entry.finding.severity
        ? entry.finding
        : { ...entry.finding, severity: read.severity };
    adjudicated.push({ finding, action: read.action, severity: read.severity });
  }

  // The inline set is bounded. The least important findings move to the
  // summary set: they are kept, never dropped.
  const inlineIds = boundedInlineIds(adjudicated);
  for (const entry of adjudicated) {
    if (entry.action !== "inline" || inlineIds.has(entry.finding.id)) continue;
    entry.action = "summary";
    const decision = decisions.find((d) => d.id === entry.finding.id);
    if (decision) {
      decision.action = "summary";
      decision.reason = `beyond the inline bound of ${ORCHESTRATOR_MAX_INLINE}; it stays in the summary`;
    }
  }

  const inline = adjudicated.filter((e) => e.action === "inline").map((e) => e.finding);
  const summary = adjudicated.filter((e) => e.action === "summary").map((e) => e.finding);

  return {
    // The findings keep the pool's order: the reconciler reads their
    // relative order, so the orchestrator does not reshuffle them.
    findings: adjudicated.map((e) => e.finding),
    inline,
    summary,
    dropped,
    decisions,
    followUps,
    completeness,
    uncoveredContracts: uncovered,
    degraded: parsed.malformed,
    telemetry,
  };
}

/**
 * buildGroundTruth extracts the deterministic ground truth for the
 * findings the call judges.
 *
 * Fail-open: an extraction that fails contributes nothing, and the
 * adjudication runs on the claims alone. The pack's own budget bounds
 * the work (a shared character budget across the batch), so a review
 * with many findings does not turn into many git reads.
 */
async function buildGroundTruth(
  entries: PoolEntry[],
  ctx: Ctx,
  deps: Deps,
): Promise<Map<string, string>> {
  try {
    return await buildEvidencePack(
      entries.map((entry) => entry.finding),
      ctx,
      deps,
    );
  } catch (err) {
    deps.errlog?.("orchestrator", "the ground truth could not be read; the claims stand alone", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return new Map();
  }
}

/**
 * withKeys names the findings the call has to judge.
 *
 * The key is the runner's, not the model's: the finding's own id came
 * from the packet's model and can be anything, while the key is a
 * short token the adjudication answer echoes back.
 */
function withKeys(entries: PoolEntry[]): PoolEntry[] {
  entries.forEach((entry, index) => {
    entry.key = `f${index}`;
  });
  return entries;
}

/**
 * readDecision reads one finding's verdict into a decision.
 *
 * The verdict vocabulary is the shared one: `confirmed` keeps the
 * finding, `revised` keeps it with a corrected severity, `rejected`
 * drops it. The asymmetry lives here too: a finding the orchestrator
 * could not judge is KEPT, and a rejection that carries no reason is
 * not a rejection at all.
 */
function readDecision(
  reading: OrchestratorVerdictReading | undefined,
  malformed: boolean,
  malformedReason: string,
  severity: Severity,
): {
  verdict: OrchestratorVerdict;
  severity: Severity;
  action: OrchestratorAction;
  reason: string;
  unjudged: boolean;
} {
  if (!reading) {
    return {
      verdict: "confirmed",
      severity,
      action: "summary",
      reason: malformed
        ? `the orchestrator's answer could not be read (${malformedReason}); the finding was kept`
        : "the orchestrator did not judge this finding; it was kept",
      unjudged: true,
    };
  }
  if (reading.verdict === "rejected" && !reading.reason) {
    return {
      verdict: "confirmed",
      severity,
      action: "summary",
      reason: "the rejection carried no reason; the finding was kept",
      unjudged: true,
    };
  }
  if (reading.verdict === "rejected") {
    return {
      verdict: "rejected",
      severity,
      action: "drop",
      reason: reading.reason,
      unjudged: false,
    };
  }
  if (reading.verdict === "revised") {
    return {
      verdict: "revised",
      severity: reading.severity ?? severity,
      action: reading.placement,
      reason: reading.reason,
      unjudged: false,
    };
  }
  return {
    verdict: "confirmed",
    severity: reading.severity ?? severity,
    action: reading.placement,
    reason: reading.reason,
    unjudged: false,
  };
}

/**
 * boundedInlineIds are the findings that keep their inline place.
 *
 * The most severe findings keep it: the bound moves the least important
 * ones into the summary, never out of the review.
 */
function boundedInlineIds(
  kept: Array<{ finding: Finding; action: OrchestratorAction }>,
): Set<string> {
  const candidates = kept.filter((e) => e.action === "inline");
  const ranked = [...candidates].sort((a, b) => {
    const bySeverity =
      SEVERITY_ORDER.indexOf(a.finding.severity) -
      SEVERITY_ORDER.indexOf(b.finding.severity);
    if (bySeverity !== 0) return bySeverity;
    return candidates.indexOf(a) - candidates.indexOf(b);
  });
  return new Set(
    ranked
      .slice(0, ORCHESTRATOR_MAX_INLINE)
      .map((e) => e.finding.id),
  );
}
