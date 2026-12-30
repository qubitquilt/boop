// The packet reader (BOOP-1374).
//
// A plan exists (#1373) and nothing reads it yet. This module is the
// reader: it builds the prompt one packet carries, calls the model
// with it, and parses the answer.
//
// Four rules shape the module.
//
//   1. A packet reads its own scope. The prompt carries the shared
//      review contract, the bundle's skill bodies, the per-language
//      rule layer, the contract cards, the packet's own question, and
//      ONLY its own ranges. The diff tool is scoped to the same
//      ranges, so a packet cannot read the rest of the change set.
//
//   2. The dispatch reuses the expert pool unchanged. A packet is an
//      expert with a different prompt and a different answer type, so
//      the bounded pool, the crash-resume snapshot, the budget-aware
//      per-call ceiling and the telemetry all carry over. There is
//      no second pool here.
//
//   3. `Finding` does not change. The answer wraps it: a verdict, the
//      ranges the packet read, the concerns it could not verify, and
//      the non-issues it checked.
//
//   4. A malformed answer is an empty result, not a failed run. A
//      packet that cannot be parsed leaves the run with one less
//      contribution and an explicit reason. The other packets'
//      answers stand.
//
// The stage is NOT on the review's path yet: #1377 does the cutover.
// Nothing here writes to the review; the answers ride on the run's
// state.

import { callModel, stripOpenRouterPrefix } from "./openrouter.ts";
import { safeJsonParse } from "./json_shape.ts";
import { looksLikeDiffRefusal } from "./walkthrough.ts";
import { renderRuleBlock, selectRuleBindings } from "./rules/rules.ts";
import { buildAgentTools, toolsAvailable } from "./tools.ts";
import { normalizeSeverity, parseVerification, readSkillBody, runExperts } from "./experts.ts";
import { FLAG_VERIFICATION, isEnabled } from "./flags.ts";
import { verifyFindings } from "./verification.ts";
import { telemetryFromCallResult } from "./lens_telemetry.ts";
import {
  DEFAULT_BUNDLE_QUESTION,
  SHARED_CONTRACT_MOUNT,
  bundleQuestion,
  bundleQuestionOrDefault,
  bundleSkills,
  normalizePacketBundles,
  packetQuestions,
  skillFile,
} from "./experts/registry.ts";
import { pickExpertModel } from "./agents_config.ts";
import { DEFAULT_EXPERT_TIMEOUT_MS } from "./config.ts";
import { rangeKey } from "../types.ts";
import type {
  BundleRemap,
  ContractCard,
  Ctx,
  Deps,
  ExpertFn,
  ExpertShared,
  Finding,
  FindingAssignment,
  LensTelemetry,
  Packet,
  PacketAnswer,
  PacketDeletion,
  PacketNonIssue,
  PacketRange,
  PacketResult,
  PacketVerdict,
  Plan,
  UnverifiedConcern,
  UnverifiedKind,
} from "../types.ts";

// --- The packet's identity ----------------------------------------------

/**
 * PACKET_LENS_PREFIX is the name a packet carries in the expert pool.
 *
 * The pool keys its snapshot, its telemetry and its per-lens buckets
 * by the name it dispatches, so the name has to be unique across the
 * pool. The bundle name is not: a plan's packet index is.
 */
export const PACKET_LENS_PREFIX = "packet-";

/** packetLensName is the pool name of the packet at an index. */
export function packetLensName(index: number): string {
  return `${PACKET_LENS_PREFIX}${index}`;
}

/**
 * packetExpertName is the lens a packet's findings are attributed to.
 *
 * It is the packet's concern bundle: the name a reader can act on
 * ("the failure bundle raised this"), and the name the dashboard, the
 * prior-findings lens map and the summary table already speak. A
 * packet with no bundle falls back to its pool name.
 */
export function packetExpertName(packet: Packet): string {
  const primary = packet.bundles[0];
  return primary && primary.trim() !== "" ? primary.trim() : packetLensName(packet.index);
}

// --- The prompt ----------------------------------------------------------

/**
 * PacketPromptParts are the three bodies the packet's system prompt
 * is assembled from.
 *
 * They are passed in rather than read here so the prompt builder is a
 * pure function: the caller reads the mounted files, the builder
 * decides the order.
 */
export type PacketPromptParts = {
  /** The shared review contract (`_contract.md`). */
  contract: string;
  /** The bundle's skill bodies, in the bundle's skill order. */
  skillBodies: string[];
  /** The per-language rule layer, already rendered. */
  ruleBlock: string;
};

/**
 * PacketPrompt is the packet's two halves: the system prompt (the
 * contract, the bundle's skill bodies, the rule layer) and the user
 * prompt (the contract cards, the packet's question, its ranges).
 */
export type PacketPrompt = {
  system: string;
  user: string;
};

/**
 * buildPacketSystemPrompt assembles the packet's system prompt.
 *
 * The order is the settled one: the shared review contract first, the
 * bundle's skill bodies next, the per-language rule layer last. The
 * rule layer comes last because it merges OVER the system layer (the
 * language checklist for the file this pass reviews wins a conflict
 * against the general one) — the same order the expert path uses.
 */
export function buildPacketSystemPrompt(parts: PacketPromptParts): string {
  return [parts.contract, ...parts.skillBodies, parts.ruleBlock]
    .filter((part) => part.trim() !== "")
    .join("\n\n---\n\n");
}

/**
 * buildPacketUserPrompt assembles the packet's user prompt.
 *
 * The order is the settled one: the contract cards, then the
 * packet's own question, then ONLY its own ranges. The scope comes
 * last so the question reads before the coordinates it applies to.
 */
/**
 * packetVerificationEnabled is the single owner of the packet
 * verification gate (BOOP-320): the prompt spec, the parse hold,
 * script execution and the crash-resume re-parse all read it, so
 * the parts cannot drift apart (ask-but-drop, or run-unasked).
 */
function packetVerificationEnabled(ctx: Ctx): boolean {
  return isEnabled(ctx.featureFlags ?? {}, FLAG_VERIFICATION);
}

export function buildPacketUserPrompt(
  ctx: Ctx,
  deps: Deps,
  packet: Packet,
  cards: ContractCard[],
): string {
  const toolsOn = toolsAvailable(ctx, deps);
  const verificationOn = packetVerificationEnabled(ctx);
  const packetBundles = normalizedPacketBundles(packet);
  const multiBundle = packetBundles.length > 1;
  return [
    "# Contracts in this packet",
    "",
    "These are the contracts this pass owns. A contract is a promise the",
    "code keeps to something outside itself.",
    "",
    ...renderContractCards(cards),
    "",
    "# Your question",
    "",
    renderQuestion(packet),
    "",
    multiBundle
      ? "Answer every question above for the contracts above and the ranges below, and for nothing else."
      : "Answer the question for the contracts above and the ranges below, and",
    ...(multiBundle ? [] : ["for nothing else."]),
    "",
    "# Your scope",
    "",
    "These changed line ranges are yours. Do not review anything outside",
    "them: another pass owns the rest of the change set.",
    "",
    ...renderScope(packet.ranges, packet.deletions),
    "",
    "# Diff range",
    "",
    "```",
    `pr_owner: ${ctx.prOwner}`,
    `pr_repo: ${ctx.prRepo}`,
    `pr_number: ${ctx.prNumber}`,
    `pr_head_sha: ${ctx.prHeadSha}`,
    `pr_base_ref: ${ctx.prBaseRef}`,
    `working_directory: ${ctx.paths?.repoDir || "/work/repo"}`,
    "```",
    "",
    ...(toolsOn
      ? [
          "# Tools available for verification",
          "",
          "You have a small agent tool set for verification: `run_command` " +
            "(run a shell command in the PR's working directory with a " +
            "timeout + output cap — useful for running the PR's test suite), " +
            "`read_file` (read a file inside the repo), and `git_diff` " +
            "(run `git diff <range>` for a path). This pass is scoped to " +
            "the ranges above: the diff shows those ranges and nothing " +
            "else, and a path outside them is refused. The tool guard " +
            "rejects network primitives and references to the runner's " +
            "secret mounts. Use these tools to verify a finding (e.g. " +
            "confirm a test failure, ground a line number) before reporting " +
            "it; do NOT emit raw tool-call JSON in your final response — the " +
            "SDK runs tools natively and your final text must be the JSON " +
            "answer below.",
        ]
      : []),
    "",
    "# Output spec",
    "",
    "Return a single JSON object:",
    "",
    "```json",
    "{",
    // The vocabularies come from the constants that own them, so the
    // prompt and the parser cannot advertise different answers.
    `  "verdict": "${PACKET_VERDICTS.join(" | ")}",`,
    '  "ranges_read": [',
    '    { "path": "path/to/file.ext", "start": 10, "end": 24 }',
    "  ],",
    '  "findings": [',
    "    {",
    '      "id": "unique-id-for-this-finding",',
    ...(multiBundle
      ? [`      "bundle": "${packetBundles[0]}",  // one of: ${packetBundles.join(", ")}`]
      : []),
    '      "severity": "blocking | follow-up | optional | info",',
    '      "title": "one-line summary",',
    '      "body": "1-3 sentence prose. No Observation/Impact/Suggestion formula.",',
    '      "path": "path/to/file.ext",  // optional; omit for cross-cutting findings',
    '      "line": 42  // optional; line in the post-diff file',
    // BOOP-320: the optional verification block. The runner executes
    // the script under the tool guard and records the outcome on the
    // finding, so a finding nobody checked is not trusted as Blocking.
    ...(verificationOn
      ? [
          '      "verification": {  // optional; a script that checks this finding',
          '        "description": "one line: what the script checks",',
          '        "interpreter": "sh | python3",',
          "        \"script\": \"the script body; it runs in the PR's working tree\",",
          "      },",
        ]
      : []),
    "    }",
    "  ],",
    '  "unverified": [',
    "    {",
    `      "kind": "${UNVERIFIED_KINDS.join(" | ")}",`,
    '      "question": "the question you could not answer",',
    '      "path": "path/to/file.ext",  // optional',
    '      "line": 42,  // optional',
    '      "needed": "the file, symbol, or fixture that would answer it"',
    "    }",
    "  ],",
    '  "non_issues": [',
    "    {",
    '      "check": "what you checked",',
    '      "reason": "why it is not a finding",',
    '      "path": "path/to/file.ext"  // optional',
    "    }",
    "  ]",
    "}",
    "```",
    "",
    "Rules:",
    "- `verdict` is `clear` when your scope has nothing to flag,",
    "  `concerns` when it has at least one finding, and `incomplete`",
    "  when you could not judge all of it.",
    "- `ranges_read` lists the ranges you actually read, as the objects",
    "  above. A range you did not read belongs in `unverified`, not here.",
    "- One finding per bullet. Do not combine unrelated concerns.",
    ...(multiBundle
      ? [
          `- Set \`bundle\` on each finding to ONE concern bundle whose question it answers (${packetBundles.map((b) => `\`${b}\``).join(" or ")}); do not join names with \`|\`.`,
        ]
      : []),
    "- Cite exact file paths and line numbers when you have them.",
    "- Use severity = blocking only for things that would survive",
    "  an honest 'I disagree' from the author.",
    // The unverified list is the part worth getting right: a typed
    // entry is a work item, a prose line is nothing.
    "- Every concern you could not settle goes in `unverified` with a",
    "  `kind`. Do not guess, and do not write a prose line instead: the",
    "  kind is what makes the concern routable to a follow-up pass.",
    "- Report the checks you ran that passed in `non_issues`. Noticing",
    "  what was not broken is part of the review.",
    "- Return an empty `findings` array when your scope is clean. An",
    "  empty result is a successful review.",
    "- Do not include a preamble. The JSON is the entire response.",
  ].join("\n");
}

/**
 * buildPacketPrompt assembles both halves of the packet's prompt.
 */
export function buildPacketPrompt(
  ctx: Ctx,
  deps: Deps,
  packet: Packet,
  cards: ContractCard[],
  parts: PacketPromptParts,
): PacketPrompt {
  return {
    system: buildPacketSystemPrompt(parts),
    user: buildPacketUserPrompt(ctx, deps, packet, cards),
  };
}

/**
 * renderContractCards renders the packet's contract cards.
 *
 * The cards carry the contract's name, its kind, the files it lives
 * in, its callers, the workflow it belongs to, and one line on what
 * changed. The ranges are NOT here: the scope section below carries
 * them, and the runner owns them.
 */
function renderContractCards(cards: ContractCard[]): string[] {
  if (cards.length === 0) return ["- (this packet carries no contract card)"];
  const lines: string[] = [];
  for (const card of cards) {
    lines.push(`- \`${card.contract}\` (kind: ${card.kind})`);
    lines.push(`  - Files: ${card.files.map((f) => `\`${f}\``).join(", ") || "(none)"}`);
    lines.push(
      `  - Callers: ${card.callers.map((c) => `\`${c}\``).join(", ") || "(none)"}`,
    );
    lines.push(`  - Workflow: ${card.workflow}`);
    lines.push(`  - Change: ${card.change}`);
  }
  return lines;
}

/**
 * normalizedPacketBundles returns the non-empty, unique concern
 * bundle names on a packet in order.
 */
function normalizedPacketBundles(packet: Packet): string[] {
  return normalizePacketBundles(packet.bundles);
}

/**
 * renderQuestion renders the packet's own question (or questions,
 * when a packet carries more than one concern bundle, BOOP-1394).
 *
 * The question is the concern bundle's: the catalog declares the
 * question kind a bundle's skills answer, and the packet answers that
 * question over its own scope. A packet with no bundle falls back to
 * the generic review question.
 *
 * The bundle's question is read through the registry's one owner
 * (`bundleQuestion` / `packetQuestions`), so the packet's prompt and
 * the orchestrator's judgment (#1375) ask the same thing.
 */
function renderQuestion(packet: Packet): string {
  const bundles = normalizedPacketBundles(packet);
  if (bundles.length === 0) {
    return [
      DEFAULT_BUNDLE_QUESTION,
      "",
      "Report what you find. Do not re-state what the change does.",
    ].join("\n");
  }
  if (bundles.length === 1) {
    const question = bundleQuestion(bundles[0]!);
    if (!question) {
      return [
        DEFAULT_BUNDLE_QUESTION,
        "",
        "Report what you find. Do not re-state what the change does.",
      ].join("\n");
    }
    return question;
  }
  return packetQuestions(bundles);
}

/**
 * renderScope renders the packet's ranges (and any deleted files or
 * pure deletions it owns, reported separately, BOOP-1396).
 */
function renderScope(
  ranges: readonly PacketRange[],
  deletions?: readonly PacketDeletion[],
): string[] {
  const lines: string[] = [];
  if (ranges.length === 0 && (!deletions || deletions.length === 0)) {
    return ["- (this packet owns no changed range)"];
  }
  for (const r of ranges) {
    lines.push(`- \`${r.path}:${r.start}-${r.end}\``);
  }
  if (deletions && deletions.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("Deleted lines you own (old-side line numbers):");
    for (const d of deletions) {
      const label = d.deletedFile
        ? `deleted file, old lines ${d.oldStart}-${d.oldEnd}`
        : `deleted old lines ${d.oldStart}-${d.oldEnd}`;
      lines.push(`- \`${d.path}\` (${label})`);
    }
  }
  return lines;
}

// --- The answer ----------------------------------------------------------

/**
 * PacketParseResult is the parse of one packet's reply.
 *
 * A malformed reply is an EMPTY result with `malformed` set, never a
 * throw: a packet that cannot be read is one missing contribution,
 * not a failed run.
 */
export type PacketParseResult = {
  answer: PacketAnswer;
  malformed: boolean;
  reason: string;
  /** Unknown-bundle remaps made while parsing, when any occurred (#1672). */
  bundleRemaps?: BundleRemap[];
};

/**
 * emptyPacketAnswer is the answer of a packet that produced none.
 *
 * The verdict is "incomplete": the runner cannot claim a scope it
 * never read.
 */
export function emptyPacketAnswer(): PacketAnswer {
  return {
    findings: [],
    verdict: "incomplete",
    rangesRead: [],
    unverified: [],
    nonIssues: [],
  };
}

/**
 * The kinds an unverified concern can name.
 *
 * The vocabulary is closed: the orchestrator (#1375) turns each entry
 * into a bounded follow-up packet, and the kind is what it scopes the
 * follow-up with.
 *
 * This array is the ONE place the kinds are written down. The prompt
 * renders it (the model is told the same kinds the parser accepts),
 * and the parser accepts only these. A kind added here reaches the
 * prompt and the parser together; a kind added to `UnverifiedKind`
 * and forgotten here is a compile error, because the map below is
 * keyed by that type.
 */
const UNVERIFIED_KIND_MAP: { readonly [K in UnverifiedKind]: K } = {
  "missing-context": "missing-context",
  unreadable: "unreadable",
  "outside-scope": "outside-scope",
  "external-fact": "external-fact",
  "unclear-intent": "unclear-intent",
};

export const UNVERIFIED_KINDS: readonly UnverifiedKind[] = Object.values(
  UNVERIFIED_KIND_MAP,
);

/**
 * The verdicts a packet may return.
 *
 * The same rule as the kinds: the prompt and the parser read this
 * list, so the model cannot be asked for a verdict the runner does
 * not understand.
 */
const PACKET_VERDICT_MAP: { readonly [K in PacketVerdict]: K } = {
  clear: "clear",
  concerns: "concerns",
  incomplete: "incomplete",
};

export const PACKET_VERDICTS: readonly PacketVerdict[] = Object.values(
  PACKET_VERDICT_MAP,
);

export type ParsePacketAnswerOptions = {
  /**
   * Called when a finding supplies a non-empty `bundle` value that matches
   * none of the packet's own bundles and falls back to the primary bundle.
   * The remap is also recorded on `PacketParseResult.bundleRemaps` so the
   * run artifact and the review state can report it (#1672).
   */
  onUnknownBundle?: (rawBundle: string, fallback: string, findingId: string) => void;
  /**
   * BOOP-320: when true, a finding's `verification` block is parsed
   * (its script held pending execution by the caller). When absent
   * or false the block is dropped unread, matching the classic
   * expert path with the flag off.
   */
  verificationEnabled?: boolean;
};

/**
 * parsePacketAnswer reads a packet's reply.
 *
 * The reply is one JSON object. A reply that is not one is a malformed
 * answer: an empty result with the reason, never a throw.
 */
export function parsePacketAnswer(
  text: string | null | undefined,
  packet: Packet,
  opts?: ParsePacketAnswerOptions,
): PacketParseResult {
  const raw = (text || "").trim();
  if (!raw) {
    return {
      answer: emptyPacketAnswer(),
      malformed: true,
      reason: "the packet replied with nothing",
    };
  }
  if (looksLikeDiffRefusal(raw)) {
    // The 2026-08-28 qubitquilt/boop#214 shape: a model that cannot
    // reach the diff apologises instead of answering. An apology is
    // not an answer.
    return {
      answer: emptyPacketAnswer(),
      malformed: true,
      reason: "the packet replied with a refusal",
    };
  }
  const parsed = safeJsonParse<unknown>(raw, null);
  if (!isRecord(parsed)) {
    return {
      answer: emptyPacketAnswer(),
      malformed: true,
      reason: "the packet's reply was not a JSON object",
    };
  }
  const { findings, remaps } = readFindings(parsed["findings"], packet, opts);
  const rangesRead = readRangesRead(parsed["ranges_read"], packet);
  const unverified = readUnverified(parsed["unverified"]);
  const nonIssues = readNonIssues(parsed["non_issues"]);
  return {
    answer: {
      findings,
      verdict: normalizeVerdict(parsed["verdict"], findings.length, unverified.length),
      rangesRead,
      unverified,
      nonIssues,
    },
    malformed: false,
    reason: "",
    ...(remaps.length > 0 ? { bundleRemaps: remaps } : {}),
  };
}

/**
 * normalizeVerdict reads the packet's verdict.
 *
 * A verdict outside the vocabulary is derived: an unverified concern
 * means the scope was not fully judged, a finding means there is
 * something to say, and neither means the scope is clean. A "clear"
 * next to findings is a contradiction, and the findings are the
 * substance — the packet flagged something.
 */
export function normalizeVerdict(
  raw: unknown,
  findingCount: number,
  unverifiedCount: number,
): PacketVerdict {
  const stated = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  let verdict: PacketVerdict;
  if (isPacketVerdict(stated)) {
    verdict = stated;
  } else if (unverifiedCount > 0) {
    verdict = "incomplete";
  } else if (findingCount > 0) {
    verdict = "concerns";
  } else {
    verdict = "clear";
  }
  if (verdict === "clear" && findingCount > 0) verdict = "concerns";
  return verdict;
}

/**
 * packetAssignment is the assignment a finding from a packet carries.
 *
 * It names the packet, the concern bundle the finding answered, the
 * question that bundle asked, and the contracts the packet carried.
 * When a packet carries more than one concern bundle (BOOP-1394),
 * `bundleOverride` selects which of the packet's bundles the finding
 * answered; anything outside the packet's bundle list falls back to
 * the packet's primary bundle, and the caller records the remap so it
 * is visible in the run artifact (#1672).
 *
 * A packet with no bundle falls back to the generic review question:
 * the runner does not invent a concern.
 */
export function packetAssignment(
  packet: Packet,
  bundleOverride?: string,
): FindingAssignment {
  const bundles = normalizedPacketBundles(packet);
  const candidate = typeof bundleOverride === "string" ? bundleOverride.trim() : "";
  let bundle = bundles[0] ?? "";
  if (candidate !== "") {
    const matched = bundles.find(
      (b) => b.toLowerCase() === candidate.toLowerCase(),
    );
    if (matched) bundle = matched;
  }
  return {
    packet: packet.index,
    bundle,
    question: bundleQuestionOrDefault(bundle),
    contracts: [...packet.contracts],
  };
}

/**
 * readFindings reads the packet's findings.
 *
 * The shape is the existing `Finding` shape, unchanged: the kill
 * filter, the line anchor, the pre-existing gate, the scope
 * validator, the narrator, the summary reconciler and the dashboard
 * all read it, and a packet's findings are ordinary findings.
 *
 * Every finding carries its assignment (BOOP-1376, BOOP-1394), so the
 * orchestrator and the decision API know which question it was asked.
 * On a multi-bundle packet, a finding that names one of the packet's
 * bundles in `bundle` is attributed to that bundle and its question;
 * an omitted bundle falls back to the packet's primary bundle, and an
 * unknown one falls back to it too while recording the remap so the
 * reviewer can see it (#1672).
 */
function readFindings(
  raw: unknown,
  packet: Packet,
  opts?: ParsePacketAnswerOptions,
): { findings: Finding[]; remaps: BundleRemap[] } {
  if (!Array.isArray(raw)) return { findings: [], remaps: [] };
  const allowedBundles = normalizedPacketBundles(packet);
  const defaultAssignment = packetAssignment(packet);
  const defaultExpert = packetExpertName(packet);
  const out: Finding[] = [];
  const remaps: BundleRemap[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!isRecord(entry)) continue;
    const id = readText(entry["id"]) || `${packetLensName(packet.index)}-${i}`;
    const title = readText(entry["title"]) || "(no title)";
    const rawBundle = readText(entry["bundle"]);
    const assignment = rawBundle
      ? packetAssignment(packet, rawBundle)
      : defaultAssignment;
    if (
      rawBundle &&
      !allowedBundles.some((b) => b.toLowerCase() === rawBundle.toLowerCase())
    ) {
      opts?.onUnknownBundle?.(rawBundle, assignment.bundle, id);
      remaps.push({
        packet: packet.index,
        findingId: id,
        rawBundle,
        fallbackBundle: assignment.bundle,
      });
    }
    const expert = assignment.bundle !== "" ? assignment.bundle : defaultExpert;
    const finding: Finding = {
      id,
      expert,
      severity: normalizeSeverity(entry["severity"]),
      title,
      body: typeof entry["body"] === "string" ? entry["body"] : "",
      assignment,
    };
    const path = readText(entry["path"]);
    if (path) finding.path = path;
    const line = readInteger(entry["line"]);
    if (line !== null && line > 0) finding.line = line;
    // BOOP-320: hold the packet's verification script pending
    // execution. The script rides the finding only until
    // verifyFindings replaces it with the receipt.
    if (opts?.verificationEnabled) {
      const verification = parseVerification(entry["verification"]);
      if (verification) finding.verification = verification;
    }
    out.push(finding);
  }
  return { findings: out, remaps };
}

/**
 * readRangesRead reads the ranges the packet says it read.
 *
 * Only the ranges the packet OWNS survive. A range the packet was
 * never given is not something it can have read, so it is dropped
 * rather than carried into the coverage report.
 */
function readRangesRead(raw: unknown, packet: Packet): PacketRange[] {
  if (!Array.isArray(raw)) return [];
  const owned = new Map<string, PacketRange>();
  for (const range of packet.ranges) {
    owned.set(rangeKey(range.path, range.start, range.end), range);
  }
  const out: PacketRange[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const path = readText(entry["path"]);
    const start = readInteger(entry["start"]);
    const end = readInteger(entry["end"]);
    if (!path || start === null || end === null) continue;
    const key = rangeKey(path, start, end);
    const range = owned.get(key);
    if (!range) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(range);
  }
  return out;
}

/**
 * readUnverified reads the typed list of concerns the packet could
 * not verify.
 *
 * An entry without a kind in the vocabulary, or without a question,
 * is dropped: the orchestrator cannot route it, and a routable entry
 * is the whole point of the list.
 */
function readUnverified(raw: unknown): UnverifiedConcern[] {
  if (!Array.isArray(raw)) return [];
  const out: UnverifiedConcern[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const kind = readText(entry["kind"]).toLowerCase();
    if (!isUnverifiedKind(kind)) continue;
    const question = readText(entry["question"]);
    if (!question) continue;
    const concern: UnverifiedConcern = { kind, question };
    const path = readText(entry["path"]);
    if (path) concern.path = path;
    const line = readInteger(entry["line"]);
    if (line !== null && line > 0) concern.line = line;
    const needed = readText(entry["needed"]);
    if (needed) concern.needed = needed;
    out.push(concern);
  }
  return out;
}

/**
 * readNonIssues reads the checks the packet ran and deliberately did
 * not flag. An entry without both a check and a reason is dropped:
 * the contract asks for the reason, and a check without one says
 * nothing.
 */
function readNonIssues(raw: unknown): PacketNonIssue[] {
  if (!Array.isArray(raw)) return [];
  const out: PacketNonIssue[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const check = readText(entry["check"]);
    const reason = readText(entry["reason"]);
    if (!check || !reason) continue;
    const nonIssue: PacketNonIssue = { check, reason };
    const path = readText(entry["path"]);
    if (path) nonIssue.path = path;
    out.push(nonIssue);
  }
  return out;
}

function isUnverifiedKind(value: string): value is UnverifiedKind {
  return (UNVERIFIED_KINDS as readonly string[]).includes(value);
}

function isPacketVerdict(value: string): value is PacketVerdict {
  return (PACKET_VERDICTS as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

// --- The packet's call ---------------------------------------------------

/**
 * PacketAnswerRecord is what the runner remembers about one packet's
 * answer: the answer itself, and whether the reply was malformed.
 */
export type PacketAnswerRecord = {
  answer: PacketAnswer;
  malformed: boolean;
  reason: string;
  bundleRemaps?: BundleRemap[];
};

/**
 * makePacketExpert builds the expert function one packet runs under.
 *
 * The function is an ordinary expert: the pool calls it with the
 * shared context, it makes one model call, and it returns findings
 * and telemetry. What differs is the prompt and the answer type.
 *
 * `onAnswer` receives the parsed answer so the dispatcher can collect
 * it: the pool only carries findings and telemetry out of an expert,
 * and the packet's verdict, ranges read, unverified concerns and
 * non-issues have to come back too.
 */
export function makePacketExpert(
  packet: Packet,
  cards: ContractCard[],
  onAnswer: (record: PacketAnswerRecord) => void,
): ExpertFn {
  return async (
    ctx: Ctx,
    deps: Deps,
    shared: ExpertShared = {},
  ): Promise<{ findings: Finding[]; telemetry: LensTelemetry | null }> => {
    const parts = await readPacketPromptParts(ctx, deps, packet);
    const prompt = buildPacketPrompt(ctx, deps, packet, cards, parts);
    // The same per-call ceiling the expert path uses: the run's
    // remaining wall-clock budget bounds the call too, and the
    // tighter of the two wins.
    const timeoutMs = Math.min(
      ctx.expertTimeoutMs || DEFAULT_EXPERT_TIMEOUT_MS,
      shared.callCeilingMs ?? Number.POSITIVE_INFINITY,
    );
    const callModelFn = deps.callOpenRouter || callModel;
    // BOOP-1374, BOOP-1396: the diff tool is scoped to the packet's
    // own ranges and deletions, so a packet reads its own deleted
    // files/lines and cannot read the change set outside its scope.
    const tools = buildAgentTools(ctx, deps, {
      rangeScope: packet.ranges,
      ...(packet.deletions && packet.deletions.length > 0
        ? { deletionScope: packet.deletions }
        : {}),
    });
    const settings = ctx.agentSettings;
    const model =
      (settings ? pickExpertModel(settings, packetExpertName(packet), ctx) : null) ||
      stripOpenRouterPrefix(ctx.openrouterModel);
    const callResult = await callModelFn(prompt.user, {
      ...deps,
      model,
      stage: `packet:${packetLensName(packet.index)}`,
      timeoutMs,
      system: prompt.system,
      tools,
    });
    const text = (callResult?.text || "").trim();
    // BOOP-320: a packet is an expert like any other. When the
    // verification flag is on, the prompt asked for a script and
    // the parse held it; run it here under the same guard the
    // classic path uses, so the receipt rides the finding into
    // the gather, the cap and the narrator.
    const verificationOn = packetVerificationEnabled(ctx);
    const parsed = parsePacketAnswer(text, packet, {
      verificationEnabled: verificationOn,
      onUnknownBundle: (rawBundle, fallback, findingId) => {
        deps.errlog?.(
          "packet",
          "finding named an unknown bundle; falling back to the packet's primary bundle",
          {
            packet: packetLensName(packet.index),
            finding: findingId,
            raw_bundle: rawBundle,
            fallback,
            allowed: normalizedPacketBundles(packet),
          },
        );
      },
    });
    const findings = verificationOn
      ? await verifyFindings(parsed.answer.findings, ctx, deps)
      : parsed.answer.findings;
    // The reply is kept beside the dispatch snapshot so a crash-resume
    // attempt can re-use it. The file holds both the raw text and the
    // post-verification findings with their receipts, so the resume path
    // uses them directly instead of re-running verifyFindings (which
    // would re-execute the scripts, flip the receipt, and spend the
    // verification budget twice).
    await writePacketReply(deps, {
      index: packet.index,
      text,
      findings,
    });
    onAnswer({
      answer: { ...parsed.answer, findings },
      malformed: parsed.malformed,
      reason: parsed.reason,
      ...(parsed.bundleRemaps ? { bundleRemaps: parsed.bundleRemaps } : {}),
    });
    const telemetry = telemetryFromCallResult(
      packetLensName(packet.index),
      callResult,
      ctx.openrouterModel,
    );
    return { findings, telemetry };
  };
}

/**
 * readPacketPromptParts reads the three bodies the packet's system
 * prompt is assembled from: the shared review contract, the bundle's
 * skill bodies, and the per-language rule layer.
 *
 * The contract is required: a packet without the shared rules has no
 * voice, no tiers and no ID scheme, so a contract that cannot be read
 * fails the packet. A skill body that cannot be read is skipped and
 * logged: the packet still answers its question with the checklists
 * it does have, and the gap is visible.
 */
async function readPacketPromptParts(
  ctx: Ctx,
  deps: Deps,
  packet: Packet,
): Promise<PacketPromptParts> {
  const configSrc = deps?.paths?.configSrc || "/home/runner/.config/runner";
  const fs = deps.fs;
  const contract = await readSkillBody(
    `${configSrc}/skills/boop/${SHARED_CONTRACT_MOUNT}`,
    fs,
    deps,
  );
  const skillBodies: string[] = [];
  const seenSkills = new Set<string>();
  for (const bundleName of normalizedPacketBundles(packet)) {
    for (const name of bundleSkills(bundleName)) {
      if (seenSkills.has(name)) continue;
      seenSkills.add(name);
      const rel = skillFile(name);
      if (!rel) continue;
      try {
        const body = await readSkillBody(`${configSrc}/skills/boop/${rel}`, fs, deps);
        if (body.trim() !== "") skillBodies.push(body);
      } catch (err) {
        deps.errlog?.("packet", "a skill body could not be read; the packet continues without it", {
          packet: packetLensName(packet.index),
          skill: name,
          err: String(err instanceof Error ? err.message : err),
        });
      }
    }
  }
  // The rule layer is the checklist for the language of the files
  // this pass reviews, so it is narrowed to the packet's own files.
  const ruleBlock = renderRuleBlock(
    selectRuleBindings(ctx.ruleBindings, packetPaths(packet)),
  );
  return { contract, skillBodies, ruleBlock };
}

/**
 * packetPaths is the packet's own paths: the files its ranges are in.
 */
export function packetPaths(packet: Packet): string[] {
  const out: string[] = [];
  for (const range of packet.ranges) {
    if (!out.includes(range.path)) out.push(range.path);
  }
  return out;
}

// --- The dispatch --------------------------------------------------------

/**
 * PacketDispatchResult is what the packet dispatch hands back.
 */
export type PacketDispatchResult = {
  /** One result per packet, in plan order. */
  packets: PacketResult[];
  /** The findings every packet produced, in packet order. */
  findings: Finding[];
  /** The packets the pool reported as failed. */
  failed: Array<{ name: string; err: unknown }>;
  /** The telemetry rows, one per packet that ran. */
  telemetry: LensTelemetry[];
};

/**
 * dispatchPackets runs a plan's packets.
 *
 * The dispatch is the expert pool, unchanged: the packets are
 * registered as expert overrides, so the bounded pool, the
 * crash-resume snapshot, the budget-aware per-call ceiling and the
 * telemetry all behave as they do today.
 */
export async function dispatchPackets(
  ctx: Ctx,
  deps: Deps,
  plan: Plan,
  cards: ContractCard[],
): Promise<PacketDispatchResult> {
  const packets = plan?.packets ?? [];
  if (packets.length === 0) {
    return { packets: [], findings: [], failed: [], telemetry: [] };
  }

  // The packet dispatch keeps its own snapshot: the expert dispatch's
  // snapshot carries the skill names, and one file cannot carry both
  // vocabularies. The replies sit beside it.
  const snapshotPath = packetSnapshotPath(deps.dispatchSnapshotPath);

  // The answers the dispatcher collects. A packet that already
  // answered in an earlier attempt keeps its answer: the pool skips
  // a completed packet, so the reply on disk is the only place its
  // verdict, ranges read, unverified concerns and non-issues can
  // come from.
  const answers = new Map<number, PacketAnswerRecord>();
  const verificationOn = packetVerificationEnabled(ctx);
  for (const packet of packets) {
    const persisted = await readPacketReply(deps.fs, snapshotPath, packet.index);
    if (persisted === null) continue;

    // Parse the reply to get the non-findings answer fields
    // (verdict, rangesRead, unverified, nonIssues). These are not
    // affected by verification, so we always need them regardless of
    // whether we use persisted findings or re-verify.
    const parsed = parsePacketAnswer(persisted.text, packet, {
      verificationEnabled: verificationOn,
      onUnknownBundle: (rawBundle, fallback, findingId) => {
        deps.errlog?.(
          "packet",
          "finding named an unknown bundle; falling back to the packet's primary bundle",
          {
            packet: packetLensName(packet.index),
            finding: findingId,
            raw_bundle: rawBundle,
            fallback,
            allowed: normalizedPacketBundles(packet),
          },
        );
      },
    });

    // BOOP-320: if the first attempt wrote verified findings (with
    // receipts, no scripts), use them directly on resume instead of
    // re-running verifyFindings. Re-running would re-execute the
    // scripts, flip a confirmed receipt to unverified, and spend the
    // per-expert verification budget twice.
    // No persisted findings: verify now (backward compatibility for
    // in-flight runs that wrote only the text before verifyFindings
    // completed).
    const findings = persisted.findings
      ? persisted.findings
      : verificationOn
        ? await verifyFindings(parsed.answer.findings, ctx, deps)
        : parsed.answer.findings;
    answers.set(packet.index, {
      answer: { ...parsed.answer, findings },
      malformed: parsed.malformed,
      reason: parsed.reason,
      ...(parsed.bundleRemaps ? { bundleRemaps: parsed.bundleRemaps } : {}),
    });
  }

  const overrides: Record<string, ExpertFn> = {};
  for (const packet of packets) {
    const packetCards = cardsForPacket(packet, cards);
    overrides[packetLensName(packet.index)] = makePacketExpert(
      packet,
      packetCards,
      (record) => {
        answers.set(packet.index, record);
      },
    );
  }

  const packetDeps: Deps = {
    ...deps,
    expertOverrides: { ...(deps.expertOverrides || {}), ...overrides },
    ...(snapshotPath ? { dispatchSnapshotPath: snapshotPath } : {}),
  };

  const names = packets.map((packet) => packetLensName(packet.index));
  const shared: ExpertShared = {
    walkthrough: ctx.walkthrough,
    findings: [],
  };

  const result = await runExperts(names, ctx, packetDeps, shared);

  const failureByName = new Map(result.failed.map((f) => [f.name, f.err]));
  const telemetryByLens = new Map(result.lensTelemetry.map((t) => [t.lens, t]));
  const packetResults: PacketResult[] = packets.map((packet) => {
    const name = packetLensName(packet.index);
    const failure = failureByName.get(name);
    if (failure !== undefined) {
      return {
        index: packet.index,
        answer: emptyPacketAnswer(),
        malformed: false,
        failed: true,
        reason: describeError(failure),
        telemetry: telemetryByLens.get(name) ?? null,
      };
    }
    const record = answers.get(packet.index);
    if (!record) {
      return {
        index: packet.index,
        answer: emptyPacketAnswer(),
        malformed: false,
        failed: false,
        reason: "the packet produced no answer",
        telemetry: telemetryByLens.get(name) ?? null,
      };
    }
    return {
      index: packet.index,
      answer: record.answer,
      malformed: record.malformed,
      failed: false,
      reason: record.reason,
      telemetry: telemetryByLens.get(name) ?? null,
      ...(record.bundleRemaps ? { bundleRemaps: record.bundleRemaps } : {}),
    };
  });

  deps.log?.("packet", "the packets answered", {
    packets: packetResults.length,
    findings: result.findings.length,
    malformed: packetResults.filter((p) => p.malformed).length,
    failed: packetResults.filter((p) => p.failed).length,
  });

  return {
    packets: packetResults,
    findings: result.findings,
    failed: result.failed,
    telemetry: result.lensTelemetry,
  };
}

/**
 * cardsForPacket picks the contract cards the packet carries.
 */
export function cardsForPacket(
  packet: Packet,
  cards: ContractCard[],
): ContractCard[] {
  const wanted = new Set(packet.contracts);
  return cards.filter((card) => wanted.has(card.contract));
}

// --- The crash-resume record --------------------------------------------

/**
 * packetSnapshotPath is the packet dispatch's own snapshot path.
 *
 * The expert dispatch's snapshot carries the skill names, and one
 * file cannot carry both vocabularies: the packet dispatch keeps its
 * own.
 */
export function packetSnapshotPath(base: string | undefined): string | undefined {
  return base ? `${base}.packets` : undefined;
}

/**
 * packetReplyPath is where one packet's reply record is kept.
 *
 * It sits beside the dispatch snapshot, which is where the pool's
 * own crash-resume state lives: a retried run reads both, and the
 * pool's "completed" list says which packets it skips.
 *
 * The base is the PACKET dispatch's snapshot path, so the writer (the
 * packet, which runs under the pool) and the reader (the dispatcher)
 * name the same file.
 */
export function packetReplyPath(
  snapshotPath: string | undefined,
  index: number,
): string | null {
  if (!snapshotPath) return null;
  return `${snapshotPath}.packet-${index}.json`;
}

/**
 * PersistedPacketReply is what writePacketReply writes and
 * readPacketReply reads: the raw reply text, and optionally the
 * post-verification findings with their receipts (written after
 * verifyFindings runs so the resume path can use them directly
 * instead of re-running the scripts). `findings` is absent in
 * records left by binaries that wrote only the raw text.
 */
export type PersistedPacketReply = {
  index: number;
  text: string;
  /** Post-verifyFindings findings with receipts attached. */
  findings?: Finding[];
};

/**
 * writePacketReply keeps a packet's raw reply with its
 * post-verification findings and receipts attached.
 *
 * Best-effort: a failed write must not fail the packet. The reply is
 * what the crash-resume path reads back, and a missing file costs one
 * packet's verdict on a retried run. With findings present the resume
 * path uses them directly instead of re-running verifyFindings, so the
 * first attempt's receipt is preserved and the verification budget is
 * not spent twice.
 */
async function writePacketReply(
  deps: Deps,
  record: PersistedPacketReply,
): Promise<void> {
  const path = packetReplyPath(deps.dispatchSnapshotPath, record.index);
  if (!path) return;
  try {
    await deps.fs.writeFile(path, JSON.stringify(record), { mode: 0o600 });
  } catch (err) {
    deps.log?.("packet", "the packet reply could not be written", {
      packet: packetLensName(record.index),
      err: String(err instanceof Error ? err.message : err),
    });
  }
}

/**
 * readPacketReply reads a packet's reply record back. Null when there
 * is none, or when it cannot be read.
 *
 * Returns the raw text and optionally the verified findings with
 * receipts already attached — when findings are present the resume
 * path uses them directly instead of re-running verifyFindings.
 * `malformed` and `reason` are always derived from the raw text by
 * parsePacketAnswer, so they are not persisted in the record.
 */
async function readPacketReply(
  fs: Deps["fs"],
  snapshotPath: string | undefined,
  index: number,
): Promise<PersistedPacketReply | null> {
  const path = packetReplyPath(snapshotPath, index);
  if (!path) return null;
  try {
    const data = await fs.readFile(path, "utf8");
    const raw = typeof data === "string" ? data : data.toString("utf8");
    const parsed = safeJsonParse(raw, null);
    if (!isRecord(parsed)) return null;
    const text = parsed["text"];
    if (typeof text !== "string") return null;
    const rawFindings = parsed["findings"];
    return {
      index,
      text,
      ...(Array.isArray(rawFindings)
        ? { findings: rawFindings as Finding[] }
        : {}),
    };
  } catch {
    // A missing file is the normal first run.
    return null;
  }
}

/**
 * describeError renders a failure in one line.
 */
function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return err ? String(err) : "(unknown error)";
}
