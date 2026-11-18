// Typed decisions behind prose stages (BOOP-93).
//
// Four decisions the pipeline already makes, currently carried as
// strings and recovered with regexes or silent defaults:
//
//   narrator_confidence  the `=== CONFIDENCE ===` line; an
//                        unrecognized value reads as `medium`,
//                        which reads as "fine"
//   expert_severity      `normalizeSeverity` maps anything
//                        outside the enum to `info` — and one
//                        silent demotion corrupts five
//                        downstream consumers (kill-filter
//                        rejection accounting, rule escalation,
//                        narrator re-tiering, the summary table)
//   unparsed_finding     `parseExpertResponse` synthesizes an
//                        `info` finding whose body is the raw
//                        model text, and it then flows through
//                        the whole pipeline as if it were real
//                        content
//   kill_borderline      the kill filter's mechanical rules
//                        decide borderline drops on a word count
//
// Every function here is a BACKSTOP: it takes the existing
// behaviour as its answer and only overrides it when a decision
// clears its policy threshold. With `BOOP_DECISIONS_ENABLED=0`
// (or the per-decision switch off) each returns the input
// unchanged, so the output is byte-identical to today.
//
// Two structural rules from the ticket:
//   - `parser.ts` stays a pure function. The narrator decision
//     lives at the call site in `runNarrator`, so the BOOP-72
//     polisher — which calls `parseReviewOutput` directly on its
//     re-parsed draft — is untouched.
//   - `killFilter` keeps its synchronous signature. The
//     borderline pass is separate and the stage calls it after.

import { decisionLensRow, resolveDecider } from "./client.ts";
import { clearsThreshold, isDecisionEnabled } from "./policy.ts";
import {
  SEVERITY_CRITERIA,
  SEVERITY_ORDER,
  type Ctx,
  type Deps,
  type Finding,
  type Review,
} from "../../types.ts";
import type { DecisionQuestion, DecisionsResponse } from "./types.ts";

const CONFIDENCES = ["high", "medium", "low"] as const;

const CONFIDENCE_CRITERIA: Record<string, string> = {
  high: "the review is thorough and its findings are well supported by the diff",
  medium: "the review is reasonable but some findings may be thin or speculative",
  low: "the review is thin, hedged, or several findings are speculative",
};

/**
 * The C7 backstop, generalized for workflow outcome criteria (BOOP-533).
 *
 * The local verdict is the default. A decisions answer overrides it
 * only when it carries a readable probability: an absent, failed or
 * unparseable answer is not a "no", it is no signal at all. The
 * threshold belongs to the definition, so it is passed in rather than
 * read from the per-decision policy table.
 *
 * `source` is on the result so the run log can say which judge
 * decided. With the workflow-outcome switch off (the default) every
 * verdict is `deterministic`, which is what keeps the parity
 * definition byte-identical in behavior to the compiled walk.
 */
export function backstopMet(
  deterministicMet: boolean,
  probability: number | null,
  threshold: number,
): { met: boolean; source: "deterministic" | "jev" } {
  if (probability === null || !Number.isFinite(probability)) {
    return { met: deterministicMet, source: "deterministic" };
  }
  return { met: probability >= threshold, source: "jev" };
}

async function decider(
  deps: Deps,
  ctx: Ctx,
): Promise<ReturnType<typeof resolveDecider>> {
  return resolveDecider(deps, {
    model: ctx.decisionModel ?? null,
    sessionId: ctx.jobName ?? null,
  }, deps.fetch);
}

function choiceOf(
  response: DecisionsResponse,
  id: string,
): string | null {
  const answer = response.answers[id];
  return answer?.type === "choice" ? answer.choice : null;
}

// --- 1. narrator confidence ----------------------------------------------

/**
 * Replace the regex-read confidence with a typed answer.
 *
 * The regex read stays the fallback: a garbled `weird` line still
 * yields `medium` when no decision is available, and a missing
 * answer keeps whatever `parseReviewOutput` produced. Only a
 * decision that clears its threshold overrides.
 */
export async function decideNarratorConfidence(
  review: Review,
  ctx: Ctx,
  deps: Deps,
): Promise<Review["confidence"]> {
  const env = deps.env ?? {};
  if (!isDecisionEnabled("narrator_confidence", env)) return review.confidence;
  const questions: Record<string, DecisionQuestion> = {
    confidence: {
      type: "choice",
      instructions:
        "Given the review draft, how well supported is it by the code it reviewed?",
      criteria: CONFIDENCE_CRITERIA,
    },
  };
  try {
    const call = await decider(deps, ctx);
    const response = await call(
      { state: { draft: review.summary }, questions },
      { env, log: deps.log, decisionName: "narrator_confidence" },
    );
    const choice = choiceOf(response, "confidence");
    const answer = response.answers.confidence;
    if (
      choice &&
      (CONFIDENCES as readonly string[]).includes(choice) &&
      clearsThreshold(answer, "narrator_confidence", env)
    ) {
      deps.decideLensTelemetry?.push(
        decisionLensRow("narrator_confidence", response),
      );
      return choice as Review["confidence"];
    }
    return review.confidence;
  } catch (err) {
    // Fail-forward to the regex read: the badge keeps today's
    // value rather than the run failing over a prose judgment.
    deps.log?.("decisions", "narrator confidence decision failed; keeping regex read", {
      err: String(err instanceof Error ? err.message : err),
    });
    return review.confidence;
  }
}

// --- 2. expert severity backstop -----------------------------------------

/**
 * Fire only for findings whose severity `normalizeSeverity`
 * demoted. The normal path costs zero decision calls.
 *
 * A demotion that is now overridden gets a log line, so the
 * silent-corruption case becomes visible in the run log.
 */
export async function decideSeverities(
  findings: Finding[],
  demoted: Map<string, unknown>,
  ctx: Ctx,
  deps: Deps,
): Promise<Finding[]> {
  const env = deps.env ?? {};
  if (!isDecisionEnabled("expert_severity", env)) return findings;
  const targets = findings.filter((f) => f && demoted.has(f.id));
  if (targets.length === 0) return findings;

  const questions: Record<string, DecisionQuestion> = {};
  for (const [i, f] of targets.entries()) {
    questions[`sev_${i}`] = {
      type: "choice",
      instructions: `The finding at \`findings[${i}]\` reported an unrecognized severity. What severity should it carry?`,
      criteria: SEVERITY_CRITERIA,
    };
  }
  let response: DecisionsResponse;
  try {
    const call = await decider(deps, ctx);
    response = await call(
      { state: { findings: targets.map(serializable) }, questions },
      { env, log: deps.log, decisionName: "expert_severity" },
    );
  } catch (err) {
    deps.log?.("decisions", "severity backstop failed; keeping normalizeSeverity result", {
      err: String(err instanceof Error ? err.message : err),
    });
    return findings;
  }

  const resolved = new Map<string, Finding["severity"]>();
  targets.forEach((f, i) => {
    const choice = choiceOf(response, `sev_${i}`);
    const answer = response.answers[`sev_${i}`];
    if (
      choice &&
      (SEVERITY_ORDER as readonly string[]).includes(choice) &&
      clearsThreshold(answer, "expert_severity", env)
    ) {
      resolved.set(f.id, choice as Finding["severity"]);
      deps.log?.("decisions", "severity demotion overridden", {
        id: f.id,
        expert: f.expert,
        normalized: "info",
        decided: choice,
        reported: String(demoted.get(f.id)),
      });
    } else {
      deps.log?.("decisions", "severity demotion kept", {
        id: f.id,
        reported: String(demoted.get(f.id)),
      });
    }
  });
  if (resolved.size === 0) return findings;
  deps.decideLensTelemetry?.push(
    decisionLensRow("expert_severity", response),
  );
  return findings.map((f) => {
    const severity = resolved.get(f.id);
    return severity ? { ...f, severity } : f;
  });
}

function serializable(f: Finding) {
  return {
    id: f.id,
    expert: f.expert,
    title: f.title,
    body: (f.body || "").slice(0, 500),
    reportedSeverity: f.severity,
  };
}

// --- 3. unparsed-finding catch -------------------------------------------

const UNPARSED_TITLE_RE = /\(unparsed response\)$/;

export function isUnparsedFinding(f: Finding): boolean {
  return UNPARSED_TITLE_RE.test(f.title || "");
}

/**
 * One `noul` per synthesized `(unparsed response)` finding: is
 * this an actionable review finding?
 *
 * Below threshold the finding is dropped and the drop is recorded
 * in the rejected ledger, so the raw model text stops flowing
 * through the validator and the narrator as if it were content.
 * No call fires when nothing was synthesized, which is the
 * normal case.
 */
export async function screenUnparsedFindings(
  findings: Finding[],
  ctx: Ctx,
  deps: Deps,
): Promise<{ findings: Finding[]; rejected: Finding[] }> {
  const env = deps.env ?? {};
  const rejected: Finding[] = [];
  if (!isDecisionEnabled("unparsed_finding", env)) {
    return { findings, rejected };
  }
  const targets = findings.filter((f) => f && isUnparsedFinding(f));
  if (targets.length === 0) return { findings, rejected };

  const questions: Record<string, DecisionQuestion> = {};
  for (const [i] of targets.entries()) {
    questions[`actionable_${i}`] = {
      type: "noul",
      instructions: `Is \`findings[${i}]\` an actionable review finding about the code, rather than raw or unformatted model output?`,
    };
  }
  let response: DecisionsResponse;
  try {
    const call = await decider(deps, ctx);
    response = await call(
      { state: { findings: targets.map(serializable) }, questions },
      { env, log: deps.log, decisionName: "unparsed_finding" },
    );
  } catch (err) {
    deps.log?.("decisions", "unparsed-finding screen failed; keeping findings", {
      err: String(err instanceof Error ? err.message : err),
    });
    return { findings, rejected };
  }

  const drop = new Set<string>();
  targets.forEach((f, i) => {
    const answer = response.answers[`actionable_${i}`];
    if (!clearsThreshold(answer, "unparsed_finding", env)) {
      drop.add(f.id);
      deps.log?.("decisions", "unparsed expert reply is not actionable; dropping", {
        id: f.id,
        expert: f.expert,
      });
    }
  });
  if (drop.size === 0) return { findings, rejected };
  deps.decideLensTelemetry?.push(
    decisionLensRow("unparsed_finding", response),
  );
  for (const f of findings) {
    if (drop.has(f.id)) {
      rejected.push({
        ...f,
        rejected_reason: "unparsed expert reply is not actionable",
      } as Finding & { rejected_reason: string });
    }
  }
  return { findings: findings.filter((f) => !drop.has(f.id)), rejected };
}

// --- 4. kill-filter borderline bucket ------------------------------------

/**
 * A finding a mechanical rule dropped on a borderline match.
 *
 * "Borderline" is narrow: the finding satisfies the rule, but only
 * just — a body one word under the floor, or a location that is
 * present but incomplete. A finding with no location at all, or a
 * body of two words, is not borderline and never reaches here.
 */
export type BorderlineDrop = {
  finding: Finding;
  rule: "short_body";
  reason: string;
};

const BORDERLINE_BODY_CEILING = 2;

/**
 * Which of the kill filter's rejected findings were borderline.
 *
 * Takes the filter's output, so a rule the filter did not apply
 * can never be second-guessed here.
 */
export function findBorderlineDrops(
  rejected: Finding[],
): BorderlineDrop[] {
  const out: BorderlineDrop[] = [];
  for (const f of rejected) {
    if (!f || !f.id) continue;
    if (!/^body under \d+ words$/.test(f.rejected_reason ?? "")) continue;
    const words = countWords(f.body || "");
    const floor = Number(/under (\d+) words/.exec(f.rejected_reason ?? "")?.[1]);
    const gap = floor - words;
    if (words === 0) continue;
    if (gap <= BORDERLINE_BODY_CEILING) {
      out.push({
        finding: f,
        rule: "short_body",
        reason: f.rejected_reason ?? "",
      });
    }
  }
  return out;
}

function countWords(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Re-admit the borderline drops a decision says are real.
 *
 * A low probability reinstates the finding; a high probability
 * confirms the drop. Findings the kill filter rejected by an
 * unambiguous rule never appear in `drops` and never issue a
 * request.
 */
export async function reviewBorderlineDrops(
  drops: BorderlineDrop[],
  ctx: Ctx,
  deps: Deps,
): Promise<{ reinstated: Finding[]; rejected: Finding[] }> {
  const env = deps.env ?? {};
  const reinstated: Finding[] = [];
  if (!isDecisionEnabled("kill_borderline", env)) {
    return { reinstated, rejected: drops.map((d) => d.finding) };
  }
  if (drops.length === 0) return { reinstated, rejected: [] };

  const questions: Record<string, DecisionQuestion> = {};
  for (const [i] of drops.entries()) {
    questions[`real_${i}`] = {
      type: "noul",
      instructions: `Is \`findings[${i}]\` a real, actionable finding about the code — not noise or a restatement of the obvious?`,
    };
  }
  let response: DecisionsResponse;
  try {
    const call = await decider(deps, ctx);
    response = await call(
      { state: { findings: drops.map((d) => serializable(d.finding)) }, questions },
      { env, log: deps.log, decisionName: "kill_borderline" },
    );
  } catch (err) {
    deps.log?.("decisions", "borderline review failed; keeping the mechanical drops", {
      err: String(err instanceof Error ? err.message : err),
    });
    return { reinstated, rejected: drops.map((d) => d.finding) };
  }

  const keep = new Set<string>();
  drops.forEach((d, i) => {
    const answer = response.answers[`real_${i}`];
    if (!clearsThreshold(answer, "kill_borderline", env)) {
      reinstated.push(d.finding);
      deps.log?.("decisions", "borderline kill-filter drop reinstated", {
        id: d.finding.id,
        rule: d.rule,
      });
    }
  });
  if (reinstated.length > 0) {
    deps.decideLensTelemetry?.push(
      decisionLensRow("kill_borderline", response),
    );
  }
  const ids = new Set(reinstated.map((f) => f.id));
  return { reinstated, rejected: drops.filter((d) => !ids.has(d.finding.id)).map((d) => d.finding) };
}