// Independent adversary pass (BOOP-317).
//
// The challenge/refine validator already asks "is this finding real?".
// That pass and the experts share a pipeline and a set of assumptions;
// a second opinion from a distinct prompt catches what the first pass
// rationalised away. This module is that second opinion: after
// meta-review, one skeptical pass reads the finding, the claim, and
// the deterministic ground truth, then either keeps it, drops it, or
// downgrades its severity one step — with the reason recorded.
//
// Skepticism rises when the PR looks AI-generated (co-author trailers
// or a "generated with ..." body marker). The failure mode there is a
// confident-but-hallucinated finding, so the probability bar for
// dropping is lower. The asymmetry still governs: keeping a wrong
// comment costs seconds; deleting a right one destroys a finding
// silently. A protected subject (memory safety, concurrency,
// data loss, cross-system linkage) is never dropped on style or on
// uncertainty, and a finding with no evidence pack is never acted on.
//
// Fail-open: any request failure, missing answer, or unexpected shape
// keeps every finding. A review with a noisy second opinion is worse
// than a review with one opinion, but both beat no review.
//
// The pass is switchable: `BOOP_ADVERSARY_ENABLED=0|false` or
// `BOOP_DECISION_ADVERSARY=0|false` skips it, and the module-wide
// `BOOP_DECISIONS_ENABLED=0` brake wins over both. Default-on, matching
// `BOOP_VALIDATE_ENABLED`.

import type { Ctx, Deps, Finding, Severity } from "../types.ts";
import { SEVERITY_ORDER } from "../types.ts";
import { buildEvidencePack } from "./evidence.ts";
import { decisionLensRow, resolveDecider } from "./decisions/client.ts";
import {
  answerProbability,
  isDecisionEnabled,
  minConfidenceFor,
} from "./decisions/policy.ts";
import type {
  ChoiceAnswer,
  DecisionQuestion,
  DecisionsResponse,
} from "./decisions/types.ts";
import { scopeRange } from "./diff_scope.ts";
import { VALIDATE_MAX_FINDINGS, VERDICT_CRITERIA } from "./validate.ts";

const MAX_BODY_CHARS = 500;

export const ADVERSARY_FALLBACK_REASON = "adversary unavailable";

export type AdversaryAction = "keep" | "drop" | "downgrade";

export type AdversaryVerdict = {
  id: string;
  action: AdversaryAction;
  severity?: Severity;
  reason: string;
};

export type AdversaryResult = {
  verdicts: AdversaryVerdict[];
  aiGenerated: boolean;
  /** The probability a challenged finding must clear before action. */
  dropThreshold: number;
  /** True only when at least one challenge answer was usable. */
  ran: boolean;
};

export type AdversaryApplied = {
  kept: Finding[];
  rejected: Finding[];
  downgraded: number;
};

/** Is the pass armed? The direct switch and the decisions brake both win. */
export function adversaryEnabled(env: Record<string, string | undefined>): boolean {
  const direct = env.BOOP_ADVERSARY_ENABLED;
  if (direct === "0" || direct === "false") return false;
  return isDecisionEnabled("adversary", env);
}

/** The configured floor, exposed so the disabled path reports the same value. */
export function adversaryThreshold(env: Record<string, string | undefined>): number {
  return minConfidenceFor("adversary", env);
}

/**
 * A PR is "AI-generated" when a commit carries a co-author trailer
 * naming an AI tool, or the title/body carries a "generated with"
 * marker. Both are bounded string checks over data the runner already
 * has; no request and no model.
 */
export async function detectAiGenerated(ctx: Ctx, deps: Pick<Deps, "execFile" | "log">): Promise<boolean> {
  const text = `${ctx.prTitle ?? ""}\n${ctx.prBody ?? ""}`;
  if (AI_BODY_MARKER.test(text)) return true;
  const range = scopeRange(ctx);
  if (!range || range.startsWith("-")) return false;
  try {
    const { stdout } = await deps.execFile(
      "git",
      ["log", "--format=%B", range],
      { cwd: ctx.repoDir, timeout: 15_000, maxBuffer: 512_000 },
    );
    return AI_TRAILER.test(String(stdout ?? ""));
  } catch (err) {
    deps.log?.("adversary", "commit-message read failed; treating as human-authored", {
      err: String(err instanceof Error ? err.message : err),
    });
    return false;
  }
}

const AI_TOOLS = "claude|cursor|copilot|codex|gemini|aider|devin|openai|anthropic";
const AI_TRAILER = new RegExp(
  `co-authored-by:[^\\n]*\\b(${AI_TOOLS})\\b`,
  "i",
);
const AI_BODY_MARKER = new RegExp(
  `(generated with|made with|created with)\\s*\\[?\\s*(${AI_TOOLS})\\b|🤖\\s*generated`,
  "i",
);

// The canonical verdict vocabulary is shared with validate.ts, so the
// validator and the adversary cannot drift. The adversary maps it to its
// actions: confirmed = keep, rejected = drop, revised = downgrade one
// step.

// Map the shared verdict vocabulary onto this pass's action. An
// unrecognized choice is a parse failure (null), never a silent keep.
function parseAction(answer: ChoiceAnswer | undefined): AdversaryAction | null {
  switch (answer?.choice) {
    case "confirmed":
      return "keep";
    case "rejected":
      return "drop";
    case "revised":
      return "downgrade";
    default:
      return null;
  }
}

function nextLowerSeverity(current: Severity): Severity {
  const at = SEVERITY_ORDER.indexOf(current);
  // The type makes this unreachable today. If a future severity is added
  // without a ladder entry, keep the finding where it is rather than
  // guessing a rung (the old `optional` fallback could skip three).
  if (at < 0) return current;
  return SEVERITY_ORDER[Math.min(at + 1, SEVERITY_ORDER.length - 1)] ?? current;
}

function keepAll(
  findings: Finding[],
  aiGenerated: boolean,
  dropThreshold: number,
): AdversaryResult {
  return {
    verdicts: findings.map((f) => ({
      id: f.id,
      action: "keep",
      reason: ADVERSARY_FALLBACK_REASON,
    })),
    aiGenerated,
    dropThreshold,
    ran: false,
  };
}

/**
 * Run the pass. Fail-open on every path: a disabled switch, an empty
 * finding set, a failed request, and a partially answered response all
 * leave the findings untouched.
 */
export async function defaultAdversaryPass(
  findings: Finding[],
  ctx: Ctx,
  deps: Deps,
): Promise<AdversaryResult> {
  const env = deps.env ?? {};
  const baseThreshold = adversaryThreshold(env);
  if (!Array.isArray(findings) || findings.length === 0) {
    return keepAll([], false, baseThreshold);
  }
  if (!adversaryEnabled(env)) {
    deps.log?.("adversary", "disabled; findings unchanged", { findings: findings.length });
    return keepAll(findings, false, baseThreshold);
  }

  // Every call before the decision request is fail-open too: the stage
  // header promises the pass never throws, and a thrown prep call would
  // break that promise before the try around the request is reached.
  let aiGenerated = false;
  let groundTruth = new Map<string, string>();
  try {
    aiGenerated = await detectAiGenerated(ctx, deps);
    groundTruth = await buildEvidencePack(
      findings.slice(0, VALIDATE_MAX_FINDINGS),
      ctx,
      deps,
    );
  } catch (err) {
    deps.log?.("adversary", "preparation failed; fail-open keep", {
      err: String(err instanceof Error ? err.message : err),
    });
    return keepAll(findings, false, baseThreshold);
  }
  // AI-authored PRs lower the bar for dropping: the likelier failure is
  // a confident hallucination, not a missed nit. This is a DROP FLOOR,
  // not a skepticism score — lower means more willing to drop.
  const dropThreshold = aiGenerated
    ? Math.max(0.5, baseThreshold - 0.15)
    : baseThreshold;

  const batch = findings.slice(0, VALIDATE_MAX_FINDINGS);
  const state = {
    aiGenerated,
    findings: batch.map((f) => ({
      id: f.id,
      expert: f.expert,
      severity: f.severity,
      location: f.path
        ? `${f.path}${Number.isInteger(f.line) ? `:${f.line}` : ""}`
        : "(no location)",
      title: f.title,
      body: (f.body ?? "").slice(0, MAX_BODY_CHARS),
      ...(groundTruth.get(f.id) ? { groundTruth: groundTruth.get(f.id) } : {}),
      // BOOP-1376: the packet's question and the contracts it carried
      // ride into the state, so the challenge is asked against the
      // assignment the finding answers.
      ...(f.assignment?.question ? { question: f.assignment.question } : {}),
      ...(f.assignment && f.assignment.contracts.length > 0
        ? { contracts: [...f.assignment.contracts] }
        : {}),
    })),
  };

  let decide: Awaited<ReturnType<typeof resolveDecider>>;
  try {
    decide = await resolveDecider(
      deps,
      { model: ctx.decisionModel ?? null, sessionId: ctx.jobName ?? null },
      deps.fetch,
    );
  } catch (err) {
    deps.log?.("adversary", "decider unavailable; fail-open keep", {
      err: String(err instanceof Error ? err.message : err),
    });
    return keepAll(findings, aiGenerated, dropThreshold);
  }

  let response: DecisionsResponse;
  try {
    response = await decide(
      { state, questions: buildQuestions(state.findings) },
      { env, log: deps.log, decisionName: "adversary" },
    );
  } catch (err) {
    deps.log?.("adversary", "decision call failed; fail-open keep", {
      err: String(err instanceof Error ? err.message : err),
    });
    return keepAll(findings, aiGenerated, dropThreshold);
  }

  const verdicts: AdversaryVerdict[] = [];
  let usable = 0;
  batch.forEach((f, index) => {
    const wrong = response.answers[`wrong_${index}`];
    const wrongProbability = answerProbability(
      wrong?.type === "noul" ? wrong : undefined,
    );
    const chosen = parseAction(
      response.answers[`verdict_${index}`]?.type === "choice"
        ? (response.answers[`verdict_${index}`] as ChoiceAnswer)
        : undefined,
    );
    if (wrongProbability === null || chosen === null) {
      verdicts.push({ id: f.id, action: "keep", reason: "challenge unreadable; kept" });
      return;
    }
    usable += 1;
    if (chosen === "keep" || wrongProbability < dropThreshold) {
      verdicts.push({ id: f.id, action: "keep", reason: "challenged, evidence did not justify a change" });
      return;
    }
    // B1: no deterministic ground truth means no action. The `wrong_`
    // answer alone is not enough to delete a finding; the pack is the
    // thing the ticket calls ground truth, and its absence degrades to
    // "keep", not to "trust the prose."
    if (!groundTruth.get(f.id)) {
      verdicts.push({ id: f.id, action: "keep", reason: "no ground truth; kept" });
      return;
    }
    const label = aiGenerated ? " ai_generated" : "";
    const reason = `adversary: ${chosen} p(wrong)=${wrongProbability.toFixed(2)}${label}`;
    if (chosen === "drop") {
      verdicts.push({ id: f.id, action: "drop", reason });
      return;
    }
    const lower = nextLowerSeverity(f.severity);
    if (lower === f.severity) {
      verdicts.push({ id: f.id, action: "keep", reason: "already at the lowest severity" });
      return;
    }
    verdicts.push({ id: f.id, action: "downgrade", severity: lower, reason });
  });

  // Findings past the cap were never asked about; keep them explicitly.
  for (const f of findings) {
    if (!verdicts.some((v) => v.id === f.id)) {
      verdicts.push({ id: f.id, action: "keep", reason: "not challenged" });
    }
  }
  deps.decideLensTelemetry?.push(decisionLensRow("adversary", response));
  if (usable === 0) {
    // The provider answered nothing usable. `ran: false` says the pass
    // did not complete; a retro can tell that apart from a completed
    // pass that agreed with every finding.
    deps.log?.("adversary", "no usable challenge answers; treating as not run", {
      findings: findings.length,
    });
    return { verdicts, aiGenerated, dropThreshold, ran: false };
  }
  deps.log?.("adversary", "pass complete", {
    findings: findings.length,
    dropped: verdicts.filter((v) => v.action === "drop").length,
    downgraded: verdicts.filter((v) => v.action === "downgrade").length,
    aiGenerated,
    dropThreshold,
  });
  return { verdicts, aiGenerated, dropThreshold, ran: true };
}

// All reasoning questions lead, then all verdicts. The Decisions API
// evaluates each question independently, but the request order is what
// the model reads: committing an action before stating whether the
// evidence proves anything is the failure this ordering removes. The
// same rule lands in validate.ts (BOOP-310).
//
// BOOP-1376: the verdict question names the question the finding was
// asked, when there is one. A finding that answers a different
// question does not stand. The drop still comes from the action under
// the shared criteria AND from the ground truth, so the question has
// no drop path of its own.
type AdversaryStateEntry = {
  question?: string;
  contracts?: string[];
};

function buildQuestions(
  entries: readonly AdversaryStateEntry[],
): Record<string, DecisionQuestion> {
  const questions: Record<string, DecisionQuestion> = {};
  for (let i = 0; i < entries.length; i++) {
    questions[`wrong_${i}`] = {
      type: "noul",
      instructions: `Reason first: does the ground truth for \`findings[${i}]\` prove the finding wrong, not actionable, or already addressed? Answer yes only when the code proves it; uncertainty is no.`,
    };
  }
  for (let i = 0; i < entries.length; i++) {
    questions[`verdict_${i}`] = {
      type: "choice",
      instructions: verdictInstructions(i, entries[i]),
      criteria: VERDICT_CRITERIA,
    };
  }
  return questions;
}

/**
 * verdictInstructions is the wording of one finding's action
 * question.
 *
 * Without an assignment the wording is the pre-BOOP-1376 one, byte
 * for byte: a finding no packet produced is challenged on what it is,
 * not on a question it was never asked.
 */
function verdictInstructions(
  index: number,
  entry: AdversaryStateEntry | undefined,
): string {
  const base = `For \`findings[${index}]\`, choose the action. Be conservative: only remove what the evidence proves wrong. A finding with no groundTruth must be confirmed.`;
  const question = entry?.question;
  if (!question) return base;
  const contracts = entry?.contracts ?? [];
  const contractText =
    contracts.length > 0
      ? ` for the contract(s) ${contracts.map((c) => `\`${c}\``).join(", ")}`
      : "";
  return (
    `For \`findings[${index}]\`, choose the action. It was produced answering the question in ` +
    `\`findings[${index}].question\`${contractText}. A finding that answers a different question ` +
    `does not stand. Be conservative: only remove what the evidence proves wrong. ` +
    `A finding with no groundTruth must be confirmed.`
  );
}

/**
 * Fold the pass into the findings list. Dropped findings move to the
 * rejected ledger with the adversary stage; downgraded findings keep
 * their body and carry a visible note; kept findings are returned
 * untouched.
 */
export function applyAdversary(
  findings: Finding[],
  result: AdversaryResult,
): AdversaryApplied {
  const byId = new Map(result.verdicts.map((v) => [v.id, v]));
  const kept: Finding[] = [];
  const rejected: Finding[] = [];
  let downgraded = 0;
  for (const f of findings) {
    const verdict = byId.get(f.id);
    if (!verdict || verdict.action === "keep") {
      kept.push(f);
      continue;
    }
    if (verdict.action === "drop") {
      rejected.push({
        ...f,
        rejected_reason: verdict.reason || "adversary: dropped",
        reject_stage: "adversary.rejected",
        adversaryVerdict: "drop",
        adversaryReason: verdict.reason,
      });
      continue;
    }
    const next = verdict.severity ?? nextLowerSeverity(f.severity);
    if (next === f.severity) {
      kept.push(f);
      continue;
    }
    downgraded += 1;
    kept.push({
      ...f,
      severity: next,
      body: `${f.body}\n\n(severity downgraded by adversary pass: ${f.severity} → ${next}${verdict.reason ? ` — ${verdict.reason}` : ""})`,
      adversaryVerdict: "downgrade",
      adversaryReason: verdict.reason,
    });
  }
  return { kept, rejected, downgraded };
}
