// New decisions, all default-off (BOOP-94).
//
// BOOP-90 through BOOP-93 replace parsing — like-for-like, the
// same questions asked through a cheaper transport. These ten are
// different: each adds behaviour that did not exist, and each has
// a new failure mode. So each ships dark behind its own
// `BOOP_DECISION_<NAME>` switch, the same posture
// `BOOP_VALIDATE_ENABLED` and `BOOP_STE_LINT_ENABLED` already take.
//
// With a switch off, no request is issued and the caller gets
// today's behaviour byte for byte. That is the property
// `every decision defaults off` in decisions.test.ts pins.
//
// Three of the first ten have a measured justification:
//   - Meaning drift is the real risk of a text-rewriting
//     polisher, and nothing checked it. The 2026-09-17 canon#5 run
//     shipped a two-iteration small-drift loop that ended where it
//     started; BOOP-72 capped the budget but did not look at what
//     the rewrite said.
//   - `classifyPriorFindings` is mechanical by design and says so;
//     its `not-verifiable` bucket is the honest answer to "I
//     cannot tell from git alone", which is also the answer to
//     "this fix does not address the finding it claims to fix".
//   - The polisher's span check answers the same risk one span at a
//     time, so a rewrite that mangles one inline comment does not
//     cost the whole iteration's work.
//
// One convention for "unavailable", spelled the same way in all
// ten so a reader does not have to learn it per entry:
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
import {
  answerProbability,
  clearsThreshold,
  isDecisionEnabled,
  minConfidenceFor,
  type DecisionName,
} from "./policy.ts";
import {
  SEVERITY_CRITERIA,
  SEVERITY_ORDER,
  type Ctx,
  type Deps,
  type Finding,
  type Severity,
} from "../../types.ts";
import type {
  DecisionQuestion,
  DecisionsResponse,
  DecisionState,
  ScoreAnswer,
} from "./types.ts";

// A failed decision goes to the error stream so an operator can
// filter decision failures out of it. Either logger may be absent on
// a test seam, and a failure to log must never throw from inside the
// catch that is already handling a failure.
function logDecisionFailure(
  deps: Deps,
  msg: string,
  extra: Record<string, unknown>,
): void {
  (deps.errlog ?? deps.log)?.("decisions", msg, extra);
}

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
    logDecisionFailure(deps, `${name} decision failed; using today's behaviour`, {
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
 * module boundaries gets the full catalog. `MAX_DISPATCH_SKILLS`
 * (10) is the static default this scales against, so the top
 * tier reproduces a run with no complexity signal and the
 * tiers below it narrow the panel.
 */
export const COMPLEXITY_CEILINGS = [1, 2, 4, 7, 10] as const;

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

// --- 5. the polisher's per-span acceptance check ------------------------

/**
 * One rewritten span: the surface it touched and the text before
 * and after the rewrite.
 */
export type PolishSpan = {
  /** The surface: "summary" or "inline-<n>", counting from 1. */
  surface: string;
  /** The text the rewrite replaced. */
  before: string;
  /** The text the rewrite produced. */
  after: string;
};

/**
 * Does each rewritten span keep what the draft said?
 *
 * One `noul` per span, all of them in ONE request. The decisions
 * API evaluates every question in a request against the same state,
 * so a batch is one round trip and one price instead of one per
 * span — which is what makes a per-span check affordable inside the
 * polisher loop.
 *
 * The question is deliberately narrow — the claim, the number, the
 * hedge. "Does this draft still say the same thing?" is
 * `ste_meaning`'s question, and it runs once, on the draft the
 * runner is about to ship. A per-span question is cheaper to answer
 * and a rejection is cheap to act on: the runner puts the prior text
 * back in that one surface and keeps the rest of the rewrite.
 *
 * Fail-forward, the way every decision here does. A null response —
 * the switch is off, the call threw, the breaker is open — rejects
 * nothing: the rewrite ships as the polisher wrote it, which is what
 * every run did before this check existed. An answer that is present
 * but below the threshold is a real answer in the conservative
 * direction, so that span goes back to the text it had.
 */
export async function acceptPolishedSpans(
  spans: PolishSpan[],
  ctx: Ctx,
  deps: Deps,
): Promise<Set<string>> {
  const env = deps.env ?? {};
  const rejected = new Set<string>();
  const targets = spans.filter((s) => s && typeof s.after === "string");
  if (targets.length === 0) return rejected;
  if (!isDecisionEnabled("ste_polish_accept", env)) return rejected;

  const questions: Record<string, DecisionQuestion> = {};
  for (const [i] of targets.entries()) {
    questions[`accept_${i}`] = {
      type: "noul",
      instructions:
        `Does the rewrite at \`spans[${i}]\` keep the claim, the number, and the hedge ` +
        "that the text it replaced made? It may reword and restructure, but it must not " +
        "drop, weaken, strengthen, or invent a claim.",
    };
  }
  const response = await ask(
    {
      state: {
        spans: targets.map((s) => ({
          surface: s.surface,
          before: s.before,
          after: s.after,
        })),
      },
      questions,
    },
    "ste_polish_accept",
    ctx,
    deps,
  );
  if (!response) return rejected;

  const bar = minConfidenceFor("ste_polish_accept", env);
  targets.forEach((s, i) => {
    const answer = response.answers[`accept_${i}`];
    // No readable probability is no signal, not a verdict: the span
    // keeps the rewrite. A noul below the bar IS an answer, in the
    // conservative direction — the rewrite did not keep the claim, so
    // that span goes back to the text it had.
    const probability = answerProbability(answer);
    if (probability === null || probability >= bar) return;
    rejected.add(s.surface);
    deps.log?.("ste-polisher", "polished span rejected; keeping the prior text", {
      surface: s.surface,
      noul: probability,
    });
  });
  return rejected;
}

// --- 6. prior-findings credit --------------------------------------------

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

// --- 7. summary attribution drift ----------------------------------------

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
// --- 8. stage completion verdict ----------------------------------------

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

// --- 9. project-rule escalation severity (BOOP-484) ----------------------

// The escalator judges a violation from what the pipeline already
// holds where it runs: the changed-file set on `ctx` (BOOP-327) and
// the walkthrough's own account of the change, which is not on ctx.
// The full diff is a tool artifact; re-reading it to feed one
// judgment would cost more than the judgment is worth.

const ESCALATE_MAX_FILES = 40;
const ESCALATE_MAX_SUMMARY_CHARS = 2_000;
const ESCALATE_MAX_BODY_CHARS = 800;

/**
 * Which severity a project-rule violation should carry.
 *
 * The escalator's regex asks "is there an emoji on a code path in
 * this body?" — a narrow proxy for the question it actually needs
 * answered: "is this severity right for this change?". This asks that
 * question: a `choice` over the canonical ladder, judged from the
 * walkthrough's summary (`summary`, which ctx does not carry), the
 * changed paths on `ctx`, and the finding's own body. The answer may
 * name a tier ABOVE the reported one (an escalation, what the regex
 * would have said) or one below it (the model does not think this
 * rises to Blocking) — and preventing that false Blocking is the
 * point of the decision.
 *
 * `diff.files` is the scope's changed set when it resolved with
 * files, otherwise the selection subset recorded on
 * `ctx.changedPaths`, with every candidate's own path kept in the
 * list ahead of it. The request carries at most `ESCALATE_MAX_FILES`
 * entries, and a cut is logged where the request is built.
 *
 * Returns the findings the gate cleared, keyed by id. An absent id
 * carries no signal — the switch is off, the call failed, the answer
 * was below threshold, or it named a tier we did not ask for — and
 * the caller escalates it the way it always has.
 */
export async function decideRuleEscalation(
  candidates: Finding[],
  summary: string | undefined,
  ctx: Ctx,
  deps: Deps,
): Promise<Map<string, Severity>> {
  const env = deps.env ?? {};
  const cleared = new Map<string, Severity>();
  if (!isDecisionEnabled("rule_escalate", env)) return cleared;
  const targets = candidates.filter((f) => f && f.id && f.body);
  if (targets.length === 0) return cleared;

  const questions: Record<string, DecisionQuestion> = {};
  for (const [i] of targets.entries()) {
    questions[`sev_${i}`] = {
      type: "choice",
      instructions:
        `The finding at \`findings[${i}]\` reports a violation of the project's own ` +
        `SKILL.md rule. What severity should it carry, judged from the change and its body?`,
      criteria: SEVERITY_CRITERIA,
    };
  }
  let response: DecisionsResponse | null;
  try {
    // The request is built inside the guard: `ask` catches its own
    // transport failure, but this state build runs before it. A throw
    // here would escape into the kill-filter stage, which has no
    // catch, and an enhancement must never fail a review.
    //
    // The scope owns the PR's changed set; the selection can narrow
    // to a reviewed subset, so the scope wins when it resolved with
    // files. An empty scope is resolved-but-empty, not an answer, so
    // it falls back to the recorded paths. The cut is logged here,
    // where the request is built, rather than inside a helper that
    // reads like a getter.
    const scopeFiles = ctx.scope?.changedFiles;
    const changed =
      scopeFiles && scopeFiles.length > 0
        ? scopeFiles
        : (ctx.changedPaths ?? []);
    // A candidate's own file rides the list even when the cap would
    // cut it: the model should not judge a finding whose file is
    // absent from the change it was told about. Candidate paths go
    // first so they survive the slice.
    const candidatePaths = targets
      .map((f) => f.path)
      .filter((p): p is string => typeof p === "string" && p.length > 0);
    const ordered = [...new Set([...candidatePaths, ...changed])];
    const files = ordered.slice(0, ESCALATE_MAX_FILES);
    if (ordered.length > files.length) {
      deps.log?.("decisions", "escalation file list truncated", {
        total: ordered.length,
        sent: files.length,
        cap: ESCALATE_MAX_FILES,
      });
    }
    response = await ask(
      {
        state: {
          // The diff as the pipeline carries it: `files` plus the
          // walkthrough. The full text is never inlined — it is a
          // tool artifact, and a review-size diff would dwarf every
          // question in the request.
          diff: {
            files,
            summary: (summary ?? "").slice(0, ESCALATE_MAX_SUMMARY_CHARS),
          },
          findings: targets.map(escalationStateFor),
        },
        questions,
      },
      "rule_escalate",
      ctx,
      deps,
    );
  } catch (err) {
    logDecisionFailure(
      deps,
      "rule escalation request failed; using today's behaviour",
      { err: String(err instanceof Error ? err.message : err) },
    );
    return cleared;
  }
  if (!response) return cleared;

  targets.forEach((f, i) => {
    const answer = response.answers[`sev_${i}`];
    if (!answer || answer.type !== "choice") return;
    if (!clearsThreshold(answer, "rule_escalate", env)) return;
    if (!isSeverity(answer.choice)) return;
    cleared.set(f.id, answer.choice);
    deps.log?.("decisions", "rule escalation severity decided", {
      id: f.id,
      reported: f.severity,
      decided: answer.choice,
    });
  });
  return cleared;
}

function escalationStateFor(f: Finding) {
  return {
    id: f.id,
    expert: f.expert,
    title: f.title,
    severity: f.severity,
    path: f.path ?? "",
    line: f.line ?? 0,
    body: (f.body || "").slice(0, ESCALATE_MAX_BODY_CHARS),
  };
}

function isSeverity(value: string): value is Severity {
  return (SEVERITY_ORDER as readonly string[]).includes(value);
}

// --- 10. mined-rule promotion gate (BOOP-484) ----------------------------

/** What the gate reads off a candidate: the rule text and nothing else. */
type MinedRuleLike = { rule_body: string };

const MINED_RULE_MAX_BODY_CHARS = 2_000;

/**
 * Does this mined rule deserve a place on the panel?
 *
 * The miner's answer is already parsed defensively — a malformed
 * document, a candidate with no body, one with no source PRs, and a
 * confidence outside 0..1 never become candidates. What nothing
 * asked is whether a WELL-FORMED rule is worth promoting: a weak
 * mine emits five fluent, correctly shaped rules about nothing, and
 * today all five reach the receiver and every later lens.
 *
 * One `noul` per candidate. Above threshold the rule is promoted; at
 * or below it the rule is HELD, which is the conservative direction
 * — a rule that should not be on the panel costs attention every
 * review, a held rule costs one missed suggestion.
 *
 * Fail-forward the way every decision here does: a null response —
 * the switch is off, the call threw, the breaker is open — is not a
 * low answer, and the caller promotes everything, which is what the
 * pipeline did before this existed.
 */
export async function shouldPromoteMinedRules<T extends MinedRuleLike>(
  candidates: T[],
  ctx: Ctx,
  deps: Deps,
): Promise<{ promoted: T[]; held: T[] }> {
  const env = deps.env ?? {};
  if (!isDecisionEnabled("mined_rule_promote", env)) {
    return { promoted: candidates, held: [] };
  }
  // A candidate the gate cannot judge (no rule text) never enters
  // the request; it passes through promoted, which is what the
  // miner did before the gate existed. Partitioning here states
  // that rule once instead of re-deriving it in the return.
  const targets: T[] = [];
  const ungated: T[] = [];
  for (const c of candidates) {
    if (c && typeof c.rule_body === "string" && c.rule_body.trim() !== "") targets.push(c);
    else ungated.push(c);
  }
  if (targets.length === 0) return { promoted: candidates, held: [] };

  const questions: Record<string, DecisionQuestion> = {};
  for (const [i] of targets.entries()) {
    questions[`promote_${i}`] = {
      type: "noul",
      instructions:
        `Is \`candidates[${i}].rule_body\` a durable project rule — a convention ` +
        `this team actually follows — rather than a one-off remark about a single fix?`,
    };
  }
  const response = await ask(
    {
      state: {
        candidates: targets.map((c) => ({
          rule_body: c.rule_body.slice(0, MINED_RULE_MAX_BODY_CHARS),
        })),
      },
      questions,
    },
    "mined_rule_promote",
    ctx,
    deps,
  );
  // A null response is not a "no": the switch is off, the call
  // threw, the breaker is open — promote, which is today's
  // behaviour. This branch is whole-call; the per-candidate branch
  // below is the opposite direction.
  if (!response) return { promoted: candidates, held: [] };

  // Per candidate the direction flips: `clearsThreshold` reads an
  // absent or unreadable answer as NOT clearing, so that candidate
  // is held. That is this gate's conservative direction — a rule
  // that should not be on the panel costs attention every review, a
  // held rule costs one missed suggestion — and it is defense in
  // depth: a response missing a key throws in
  // `parseDecisionsResponse` and never reaches this loop.
  const promoted: T[] = [...ungated];
  const held: T[] = [];
  targets.forEach((c, i) => {
    const answer = response.answers[`promote_${i}`];
    if (clearsThreshold(answer, "mined_rule_promote", env)) promoted.push(c);
    else held.push(c);
  });
  return { promoted, held };
}
