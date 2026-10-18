// Independent adversary pass (BOOP-317).
//
// The challenge/refine validator already asks "is this finding real?".
// That pass and the experts share a pipeline and a set of assumptions;
// a second opinion from a distinct prompt catches what the first pass
// rationalised away. This module is that second opinion: after
// meta-review, one skeptical pass reads the finding, the claim, and
// the deterministic ground truth, then either keeps it, drops it, or
// downgrades its severity — with the reason recorded.
//
// Skepticism rises when the PR looks AI-generated (co-author trailers
// or a "generated with ..." body marker). The failure mode there is a
// confident-but-hallucinated finding, so the probability bar for
// dropping is lower. The asymmetry still governs: keeping a wrong
// comment costs seconds; deleting a right one destroys a finding
// silently. A protected subject (memory safety, concurrency,
// data loss, cross-system linkage) is never dropped on style or on
// uncertainty.
//
// Fail-open: any request failure, missing answer, or unexpected shape
// keeps every finding. A review with a noisy second opinion is worse
// than a review with one opinion, but both beat no review.
//
// The pass is switchable: `BOOP_ADVERSARY_ENABLED=0` or
// `BOOP_DECISION_ADVERSARY=0` skips it, and the module-wide
// `BOOP_DECISIONS_ENABLED=0` brake wins over both. Default-on, matching
// `BOOP_VALIDATE_ENABLED`.

import type { Ctx, Deps, Finding } from "../types.ts";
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
import { reviewRange } from "./security.ts";

const MAX_FINDINGS = 40;
const MAX_BODY_CHARS = 500;

const SEVERITIES = ["blocking", "follow-up", "optional", "info"] as const;
type Severity = (typeof SEVERITIES)[number];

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
  skepticism: number;
  ran: boolean;
};

export type AdversaryApplied = {
  kept: Finding[];
  rejected: Finding[];
  downgraded: number;
};

/** Is the pass armed? The direct switch and the decisions brake both win. */
export function adversaryEnabled(env: Record<string, string | undefined>): boolean {
  if (env.BOOP_ADVERSARY_ENABLED === "0") return false;
  return isDecisionEnabled("adversary", env);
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
  const range = reviewRange(ctx);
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

const ACTION_CRITERIA: Record<string, string> = {
  keep:
    "Keep it. Keeping a wrong comment costs seconds; deleting a right one destroys a finding silently. Keep unless the evidence PROVES the finding wrong.",
  drop:
    "The evidence proves the finding wrong, not actionable, or already addressed. Never drop a memory-safety, concurrency, data-loss, or cross-system linkage finding unless the code proves that subject correct. A pure style preference is not a finding and may be dropped.",
  downgrade:
    "The finding is real but its severity overstates the risk. Drop it one step, never promote it.",
};

const SEVERITY_CRITERIA: Record<string, string> = {
  blocking: "must be fixed before merge",
  "follow-up": "real, fix soon",
  optional: "nice to have",
  info: "context, no action required",
};

function severity(answer: ChoiceAnswer | undefined): Severity | null {
  const choice = answer?.choice;
  return choice && (SEVERITIES as readonly string[]).includes(choice)
    ? (choice as Severity)
    : null;
}

function action(answer: ChoiceAnswer | undefined): AdversaryAction | null {
  const choice = answer?.choice;
  return choice === "keep" || choice === "drop" || choice === "downgrade"
    ? choice
    : null;
}

function nextLowerSeverity(current: Finding["severity"]): Severity {
  const at = SEVERITIES.indexOf(current);
  if (at < 0) return "optional";
  return SEVERITIES[Math.min(at + 1, SEVERITIES.length - 1)] ?? "info";
}

function keepAll(findings: Finding[], aiGenerated: boolean, skepticism: number): AdversaryResult {
  return {
    verdicts: findings.map((f) => ({
      id: f.id,
      action: "keep",
      reason: ADVERSARY_FALLBACK_REASON,
    })),
    aiGenerated,
    skepticism,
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
  const baseThreshold = minConfidenceFor("adversary", env);
  if (!Array.isArray(findings) || findings.length === 0) {
    return keepAll([], false, baseThreshold);
  }
  if (!adversaryEnabled(env)) {
    deps.log?.("adversary", "disabled; findings unchanged", { findings: findings.length });
    return keepAll(findings, false, baseThreshold);
  }

  const aiGenerated = await detectAiGenerated(ctx, deps);
  // AI-authored PRs lower the bar for dropping: the likelier failure is
  // a confident hallucination, not a missed nit.
  const skepticism = aiGenerated
    ? Math.max(0.5, baseThreshold - 0.15)
    : baseThreshold;

  const groundTruth = await buildEvidencePack(findings, ctx, deps);
  const batch = findings.slice(0, MAX_FINDINGS);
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
    })),
  };

  const decide = await resolveDecider(
    deps,
    { model: ctx.decisionModel ?? null, sessionId: ctx.jobName ?? null },
    deps.fetch,
  );

  let response: DecisionsResponse;
  try {
    response = await decide(
      { state, questions: buildQuestions(batch.length) },
      { env, log: deps.log },
    );
  } catch (err) {
    deps.log?.("adversary", "decision call failed; fail-open keep", {
      err: String(err instanceof Error ? err.message : err),
    });
    return keepAll(findings, aiGenerated, skepticism);
  }

  const verdicts: AdversaryVerdict[] = [];
  batch.forEach((f, index) => {
    const wrong = response.answers[`w_${index}`];
    const probability = answerProbability(
      wrong?.type === "noul" ? wrong : undefined,
    );
    const chosen = action(
      response.answers[`a_${index}`]?.type === "choice"
        ? (response.answers[`a_${index}`] as ChoiceAnswer)
        : undefined,
    );
    if (probability === null || probability < skepticism || !chosen || chosen === "keep") {
      verdicts.push({ id: f.id, action: "keep", reason: "challenged, evidence did not justify a change" });
      return;
    }
    const label = aiGenerated ? " ai_generated" : "";
    const reason = `adversary: ${chosen} p(wrong)=${probability.toFixed(2)}${label}`;
    if (chosen === "drop") {
      verdicts.push({ id: f.id, action: "drop", reason });
      return;
    }
    const target = severity(
      response.answers[`s_${index}`]?.type === "choice"
        ? (response.answers[`s_${index}`] as ChoiceAnswer)
        : undefined,
    );
    const lower = nextLowerSeverity(f.severity);
    const next = target && SEVERITIES.indexOf(target) > SEVERITIES.indexOf(f.severity)
      ? target
      : lower;
    if (next === f.severity) {
      verdicts.push({ id: f.id, action: "keep", reason: "already at the lowest severity" });
      return;
    }
    verdicts.push({ id: f.id, action: "downgrade", severity: next, reason });
  });

  // Findings past the cap were never asked about; keep them explicitly.
  for (const f of findings) {
    if (!verdicts.some((v) => v.id === f.id)) {
      verdicts.push({ id: f.id, action: "keep", reason: "not challenged" });
    }
  }
  deps.decideLensTelemetry?.push(decisionLensRow("adversary", response));
  deps.log?.("adversary", "pass complete", {
    findings: findings.length,
    dropped: verdicts.filter((v) => v.action === "drop").length,
    downgraded: verdicts.filter((v) => v.action === "downgrade").length,
    aiGenerated,
    skepticism,
  });
  return { verdicts, aiGenerated, skepticism, ran: true };
}

// All reasoning questions lead, then all actions, then all severities.
// The Decisions API evaluates each question independently, but the
// request order is what the model reads: committing an action before
// stating whether the evidence proves anything is the failure this
// ordering removes. The same rule lands in validate.ts (BOOP-310).
function buildQuestions(count: number): Record<string, DecisionQuestion> {
  const questions: Record<string, DecisionQuestion> = {};
  for (let i = 0; i < count; i++) {
    questions[`w_${i}`] = {
      type: "noul",
      instructions: `Reason first: does the ground truth for \`findings[${i}]\` prove the finding wrong, not actionable, or already addressed? Answer yes only when the code proves it; uncertainty is no.`,
    };
  }
  for (let i = 0; i < count; i++) {
    questions[`a_${i}`] = {
      type: "choice",
      instructions: `For \`findings[${i}]\`, choose the action. Be conservative: only remove what the evidence proves wrong.`,
      criteria: ACTION_CRITERIA,
    };
  }
  for (let i = 0; i < count; i++) {
    questions[`s_${i}`] = {
      type: "choice",
      instructions: `For \`findings[${i}]\`, if the action is downgrade, choose the severity one step lower. Ignored otherwise.`,
      criteria: SEVERITY_CRITERIA,
    };
  }
  return questions;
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
        adversaryVerdict: "dropped",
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
      adversaryVerdict: "downgraded",
      adversaryReason: verdict.reason,
    });
  }
  return { kept, rejected, downgraded };
}
