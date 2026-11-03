// New decisions, all default-off (BOOP-94).
//
// BOOP-90 through BOOP-93 replace parsing — like-for-like, the
// same questions asked through a cheaper transport. These seven are
// different: each adds behaviour that did not exist, and each has
// a new failure mode. So each ships dark behind its own
// `BOOP_DECISION_<NAME>` switch, the same posture
// `BOOP_VALIDATE_ENABLED` and `BOOP_STE_LINT_ENABLED` already take.
//
// With a switch off, no request is issued and the caller gets
// today's behaviour byte for byte. That is the property
// `every decision defaults off` in decisions.test.ts pins.
//
// Two of the seven have a measured justification:
//   - Meaning drift is the real risk of a text-rewriting
//     polisher, and nothing checked it. The 2026-09-17 canon#5 run
//     shipped a two-iteration small-drift loop that ended where it
//     started; BOOP-72 capped the budget but did not look at what
//     the rewrite said.
//   - `classifyPriorFindings` is mechanical by design and says so;
//     its `not-verifiable` bucket is the honest answer to "I
//     cannot tell from git alone", which is also the answer to
//     "this fix does not address the finding it claims to fix".
//
// One convention for "unavailable", spelled the same way in all
// seven so a reader does not have to learn it per entry:
//
//   - A scalar answer (`decideComplexityTier`, `isBotBump`,
//     `hasSameClaims`) has an arm for "no answer": `null` for the
//     first two, `"unknown"` for the third — words rather than a
//     boolean there, because a falsy "no answer" and a falsy "no"
//     are the same value and `!verdict` cannot tell them apart.
//   - On a `noul`, below-threshold is NOT that: a low value is a
//     real answer in the conservative direction ("not
//     mechanical", "it drifted"), so `isBotBump` returns `false`
//     and `hasSameClaims` returns `"drifted"`, with the no-answer
//     arm reserved. A `score` has no conservative direction to
//     fall back to, so `decideComplexityTier` returns `null` for
//     both.
//   - A `choice` is the third case: below the threshold it carries
//     no usable signal, so `stageVerdict` answers `null` and the
//     caller keeps the gate's answer. `prior_findings_credit` and
//     `summary_attribution` treat a below-threshold answer the same
//     way.
//   - A collection answer (`scanForSecrets`, `creditNotVerifiable`,
//     `checkAttribution`) returns its input unchanged — no
//     redactions, no upgrades, no misattributions — which is the
//     only shape the caller has to handle anyway.
//
// Either way the caller keeps today's behaviour. What a decision
// cannot do is invent an answer it did not read: the fail-forward
// path is the no-answer arm, never a fabricated verdict.

import { decisionLensRow, resolveDecider } from "./client.ts";
import { clearsThreshold, isDecisionEnabled, type DecisionName } from "./policy.ts";
import type { Ctx, Deps } from "../../types.ts";
import type {
  DecisionQuestion,
  DecisionsResponse,
  DecisionState,
  ScoreAnswer,
} from "./types.ts";

async function ask(
  req: { state: DecisionState; questions: Record<string, DecisionQuestion> },
  name: DecisionName,
  ctx: Ctx,
  deps: Deps,
): Promise<DecisionsResponse | null> {
  const env = deps.env ?? {};
  if (!isDecisionEnabled(name, env)) return null;
  try {
    const call = await resolveDecider(deps, {
      model: ctx.decisionModel ?? null,
      sessionId: ctx.jobName ?? null,
    }, deps.fetch);
    const response = await call(req, { env, log: deps.log, decisionName: name });
    deps.decideLensTelemetry?.push(decisionLensRow(name, response));
    return response;
  } catch (err) {
    deps.log?.("decisions", `${name} decision failed; using today's behaviour`, {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

// --- 1. complexity → tier -------------------------------------------------

// Five levels, each a situation that stands alone. A tier is a
// degree along one dimension, which is what `score` is for.
const COMPLEXITY_LEVELS = [
  "a mechanical edit: generated code, a version bump, a formatting-only change",
  "a small local change inside one file with no new surface",
  "a change touching several files but with no new public surface",
  "a change that adds or alters a public surface: exported API, route, schema, config key",
  "a change that crosses module or service boundaries and changes how components interact",
];

export type ComplexityTier = 0 | 1 | 2 | 3 | 4;

/**
 * Complexity tier → dispatch ceiling. Indexed by tier.
 *
 * A mechanical edit gets a one-lens panel; a change that crosses
 * module boundaries gets five. `MAX_DISPATCH_SKILLS` (3) is the
 * static default this replaces, so a mid-range tier reproduces
 * today's behaviour exactly.
 */
export const COMPLEXITY_CEILINGS = [1, 2, 3, 5, 5] as const;

/**
 * Pick a dispatch ceiling from the diff's complexity.
 *
 * Returns null when the decision is unavailable, the answer is
 * below threshold, or no tenant quota is bound — the caller keeps
 * `dispatchCeiling()`, which is what every run did before. A tenant
 * quota always wins over this; this only chooses the ceiling when
 * nothing else has.
 */
export async function decideComplexityTier(
  fingerprint: { title: string; files: string[]; shortstat: string },
  ctx: Ctx,
  deps: Deps,
): Promise<ComplexityTier | null> {
  const response = await ask(
    {
      state: fingerprint,
      questions: {
        complexity: {
          type: "score",
          instructions:
            "How complex is this change, judged from its title, the files it touches, and the diff summary?",
          criteria: COMPLEXITY_LEVELS,
        },
      },
    },
    "complexity",
    ctx,
    deps,
  );
  const answer = response?.answers.complexity;
  if (!answer || answer.type !== "score") return null;
  if (!clearsThreshold(answer, "complexity", deps.env ?? {})) return null;
  const score = clampTier((answer as ScoreAnswer).score);
  deps.log?.("decisions", "complexity tier decided", {
    score: (answer as ScoreAnswer).score,
    tier: score,
  });
  return score;
}

function clampTier(score: number): ComplexityTier {
  if (!Number.isFinite(score)) return 0;
  return Math.min(4, Math.max(0, Math.round(score))) as ComplexityTier;
}

// --- 2. bot / dependency-bump gate ---------------------------------------

/**
 * Is this change purely mechanical — a lockfile, generated code, or
 * a version bump?
 *
 * True short-circuits dispatch to walkthrough-only. This is the
 * largest cost lever in the pipeline and the largest quality risk
 * in this file: a false positive silences the experts on a PR that
 * needed them. Hence a high threshold (0.7) and a default-off
 * switch.
 */
export async function isBotBump(
  fingerprint: { title: string; files: string[]; shortstat: string },
  ctx: Ctx,
  deps: Deps,
): Promise<boolean | null> {
  const response = await ask(
    {
      state: fingerprint,
      questions: {
        bot_bump: {
          type: "noul",
          instructions:
            "Is this change purely mechanical — a lockfile update, regenerated code, or a dependency version bump with no hand-written source change?",
        },
      },
    },
    "bot_bump",
    ctx,
    deps,
  );
  const answer = response?.answers.bot_bump;
  if (!answer || answer.type !== "noul") return null;
  if (!clearsThreshold(answer, "bot_bump", deps.env ?? {})) return false;
  deps.log?.("decisions", "mechanical change detected; experts skipped", {
    noul: answer.noul,
  });
  return true;
}

// --- 3. secret-in-diff guardrail -----------------------------------------

// Credential shapes worth catching in a body an expert copied out
// of the diff. Deliberately narrow: a false positive redacts a
// legitimate review comment about a placeholder, so the guardrail
// is a question to a model rather than a regex, and every redaction
// is recorded.
const SECRET_REDACTION = "[redacted: looks like a credential]";

/**
 * Redact any finding body that quotes a credential.
 *
 * Nothing today stops an expert from copying a key it read out of
 * the diff into a posted comment. The review still posts —
 * redaction, not a failure — and the unredacted text stays in the
 * run log only.
 *
 * Generic over the finding shape: the summary pass scans full
 * `Finding`s, the inline pass scans the projected comment shape.
 * Both only ever read `id`, `expert`, and `body`.
 */
export async function scanForSecrets<T extends { id: string; expert: string; body: string }>(
  findings: T[],
  ctx: Ctx,
  deps: Deps,
): Promise<{ findings: T[]; redacted: Array<{ id: string; expert: string }>; gap?: string }> {
  const untouched: { findings: T[]; redacted: Array<{ id: string; expert: string }>; gap?: string } = { findings, redacted: [] };
  const env = deps.env ?? {};
  if (!isDecisionEnabled("secret_guardrail", env)) return untouched;
  const targets = findings.filter((f) => f && f.body);
  if (targets.length === 0) return untouched;

  const questions: Record<string, DecisionQuestion> = {};
  for (const [i] of targets.entries()) {
    questions[`secret_${i}`] = {
      type: "noul",
      instructions: `Does \`findings[${i}].body\` quote a real credential — a live API key, token, password, or private key — rather than a placeholder or an example?`,
    };
  }
  const response = await ask(
    {
      state: { findings: targets.map((f) => ({ id: f.id, expert: f.expert, body: f.body })) },
      questions,
    },
    "secret_guardrail",
    ctx,
    deps,
  );
  if (!response) return untouched;

  const redactedIds = new Set<string>();
  for (const [i, f] of targets.entries()) {
    const answer = response.answers[`secret_${i}`];
    if (!clearsThreshold(answer, "secret_guardrail", env)) continue;
    redactedIds.add(f.id);
    deps.log?.("decisions", "redacted a credential quoted in a finding body", {
      id: f.id,
      expert: f.expert,
      // The unredacted body is never forwarded to the dashboard;
      // it lives in the run log only.
      body: f.body,
    });
  }
  if (redactedIds.size === 0) return { findings, redacted: [] };
  return {
    findings: findings.map((f) =>
      redactedIds.has(f.id) ? { ...f, body: SECRET_REDACTION } : f,
    ),
    redacted: targets
      .filter((f) => redactedIds.has(f.id))
      .map((f) => ({ id: f.id, expert: f.expert })),
    gap: `${redactedIds.size} finding body/bodies redacted: they quoted a credential read from the diff`,
  };
}

// --- 4. STE polisher drift + meaning -------------------------------------

/**
 * The three outcomes of a meaning check.
 *
 * Words, not booleans. `boolean | null` invites `if (!verdict)`,
 * which treats a disabled or failed decision as drift and throws
 * away a draft the model never said was wrong. Every arm is
 * truthy, so the only way to act is to compare against the arm
 * you mean — and a `switch` over this union is exhaustive without
 * a `default`.
 */
export type MeaningVerdict = "same" | "drifted" | "unknown";

/**
 * Does the rewrite still say the same thing?
 *
 * `"same"` the draft kept its claims, `"drifted"` it did not,
 * `"unknown"` no usable answer — the same three arms
 * `isBotBump` returns, named so the call site cannot read one as
 * another. A drifting check keeps the PRIOR draft — the same
 * contract the parse-failure path already uses. Meaning drift is
 * the real risk of a text-rewriting polisher: a draft can score
 * fewer lint violations and quietly stop making the claims it
 * started with.
 */
export async function hasSameClaims(
  before: string,
  after: string,
  ctx: Ctx,
  deps: Deps,
): Promise<MeaningVerdict> {
  const env = deps.env ?? {};
  if (!isDecisionEnabled("ste_meaning", env)) return "unknown";
  const response = await ask(
    {
      state: { before, after },
      questions: {
        meaning: {
          type: "noul",
          instructions:
            "Does `after` still make the same claims as `before`? It may reword and restructure, but it must not drop, weaken, or invent a claim about the code.",
        },
      },
    },
    "ste_meaning",
    ctx,
    deps,
  );
  const answer = response?.answers.meaning;
  if (!answer || answer.type !== "noul") return "unknown";
  const sameClaims = clearsThreshold(answer, "ste_meaning", env);
  if (!sameClaims) {
    deps.log?.("ste-polisher", "meaning drift detected; keeping the prior draft", {
      noul: answer.noul,
    });
  }
  return sameClaims ? "same" : "drifted";
}

// --- 5. prior-findings credit --------------------------------------------

export type PriorFindingRow = { id: string; headline: string; rationale: string };

/**
 * Upgrade the `not-verifiable` bucket to a real verdict.
 *
 * `fixed` and `still-open` stay mechanical — git can answer those
 * honestly. Only the "I cannot tell from git alone" bucket is
 * re-asked, and only when its rationale says why.
 */
export async function creditNotVerifiable(
  rows: PriorFindingRow[],
  ctx: Ctx,
  deps: Deps,
): Promise<Record<string, "fixed" | "still-open">> {
  const env = deps.env ?? {};
  const out: Record<string, "fixed" | "still-open"> = {};
  const targets = rows.filter((r) => r && r.id);
  if (targets.length === 0 || !isDecisionEnabled("prior_findings_credit", env)) {
    return out;
  }
  const questions: Record<string, DecisionQuestion> = {};
  for (const [i] of targets.entries()) {
    questions[`fixed_${i}`] = {
      type: "choice",
      instructions: `Does the change at \`findings[${i}]\` address the finding it claims to fix?`,
      criteria: {
        fixed: "The change fixes what the finding described.",
        "still-open":
          "The change does not address it, or touches the area without resolving it.",
      },
    };
  }
  const response = await ask(
    {
      state: {
        findings: targets.map((r) => ({
          id: r.id,
          headline: r.headline,
          rationale: r.rationale,
        })),
      },
      questions,
    },
    "prior_findings_credit",
    ctx,
    deps,
  );
  if (!response) return out;
  targets.forEach((r, i) => {
    const answer = response.answers[`fixed_${i}`];
    if (!answer || answer.type !== "choice") return;
    if (!clearsThreshold(answer, "prior_findings_credit", env)) return;
    if (answer.choice === "fixed" || answer.choice === "still-open") {
      out[r.id] = answer.choice;
    }
  });
  return out;
}

// --- 6. summary attribution drift ----------------------------------------

export type SummaryRow = { id: string; rendered: string };

/**
 * Close the reconciler's gap: it can catch a row that OMITS a
 * finding, but not one that MISATTRIBUTES it to the wrong id.
 *
 * One `noul` per rendered row, over the row text and the finding it
 * claims to describe.
 */
export async function checkAttribution(
  rows: SummaryRow[],
  byId: Record<string, { title: string; path?: string; line?: number }>,
  ctx: Ctx,
  deps: Deps,
): Promise<Set<string>> {
  const env = deps.env ?? {};
  const mismatched = new Set<string>();
  const targets = rows.filter((r) => r && r.id && byId[r.id]);
  if (targets.length === 0 || !isDecisionEnabled("summary_attribution", env)) {
    return mismatched;
  }
  const questions: Record<string, DecisionQuestion> = {};
  for (const [i] of targets.entries()) {
    questions[`attrib_${i}`] = {
      type: "noul",
      instructions: `Does the rendered row at \`rows[${i}]\` describe the finding it claims to? A row that describes a DIFFERENT finding is misattributed.`,
    };
  }
  const response = await ask(
    {
      state: {
        rows: targets.map((r) => ({ id: r.id, rendered: r.rendered, finding: byId[r.id] })),
      },
      questions,
    },
    "summary_attribution",
    ctx,
    deps,
  );
  if (!response) return mismatched;
  targets.forEach((r, i) => {
    const answer = response.answers[`attrib_${i}`];
    if (answer && answer.type === "noul" && clearsThreshold(answer, "summary_attribution", env)) {
      mismatched.add(r.id);
      deps.log?.("decisions", "summary row misattributes its finding", { id: r.id });
    }
  });
  return mismatched;
}
// --- 7. stage completion verdict ----------------------------------------

/**
 * StageVerdict is the answer to "did this stage actually finish its
 * work?".
 *
 * "complete" is the local gate's answer: the stage ran and its gate
 * accepted the result. "incomplete" says the stage ran but its result
 * is not what the stage was supposed to produce. `null` is the
 * no-answer arm: the switch is off, the request failed, or the
 * answer did not clear the threshold.
 */
export type StageVerdict = "complete" | "incomplete";

/**
 * StageVerdictFacts are the facts a stage verdict is judged on.
 *
 * The stage's id and what it was asked to do, plus whatever the
 * stage produced. The facts are the state the decision reads; a
 * stage with nothing to say cannot be judged, so the caller passes
 * what the stage knows.
 */
export type StageVerdictFacts = {
  /** The stage id, e.g. "narrate". */
  stageId: string;
  /** What the stage was asked to do, in one line. */
  intent: string;
  /** What the stage produced, in one line. */
  outcome: string;
};

/**
 * decideStageVerdict asks the decisions API whether a stage finished
 * its work.
 *
 * The local gate's answer is the default: the stage passed its gate,
 * so the verdict is "complete". This decision can record a different
 * one, but only when the switch is on — and the switch is off by
 * default, so a run without it issues no request and every stage
 * keeps the verdict the gate gave it.
 *
 * The question is a `choice` between "complete" and "incomplete".
 * A `choice` below the threshold carries no usable signal: the
 * answer is the no-answer arm, the caller keeps the gate's answer,
 * and the recorded verdict is always one the decision was confident
 * about.
 */
export async function decideStageVerdict(
  facts: StageVerdictFacts,
  ctx: Ctx,
  deps: Deps,
): Promise<StageVerdict | null> {
  const env = deps.env ?? {};
  if (!isDecisionEnabled("stage_verdict", env)) return null;
  const response = await ask(
    {
      state: {
        stage: facts.stageId,
        intent: facts.intent,
        outcome: facts.outcome,
      },
      questions: {
        stage_verdict: {
          type: "choice",
          instructions: `The workflow stage "${facts.stageId}" was asked to ${facts.intent}. It produced: ${facts.outcome}. Did the stage finish its work?`,
          criteria: {
            complete: "The stage did what it was asked to do.",
            incomplete: "The stage did not do what it was asked to do.",
          },
        },
      },
    },
    "stage_verdict",
    ctx,
    deps,
  );
  if (!response) return null;
  const answer = response.answers["stage_verdict"];
  if (!answer || answer.type !== "choice") return null;
  // A `choice` below the threshold carries no usable signal: the
  // caller keeps the gate's answer and the map never records a
  // verdict the decision was not confident about.
  if (!clearsThreshold(answer, "stage_verdict", env)) return null;
  if (answer.choice === "incomplete") {
    deps.log?.("decisions", "stage verdict says the stage did not finish", {
      stage: facts.stageId,
    });
    return "incomplete";
  }
  if (answer.choice === "complete") return "complete";
  return null;
}
