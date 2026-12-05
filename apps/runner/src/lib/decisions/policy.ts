// Decision policy (BOOP-90).
//
// Three things live here and nowhere else:
//
//   1. Which decisions exist and whether each is on by default.
//   2. The probability below which an answer is treated as "no
//      usable signal".
//   3. The model a decision routes to when nothing above it names
//      one (optional, BOOP-483).
//
// All three are data. TypeSafe documents that numeric score spacing
// on `jev-1.13` is weakly calibrated, so the honest place for a
// threshold is a table an operator can read and later tune against
// the recorded `decisions:<name>` lens rows — not a comparison
// scattered through five call sites. A model move is the same kind
// of tuning, so the column lives in the same table.
//
// There is deliberately no `fallback` field. Each call site already
// has a different fallback shape (a Classification, a Finding
// verdict, a severity string), and a `fallback` column here would
// be a value no code reads.
//
// What a threshold MEANS depends on the primitive, and conflating
// the two is the easy mistake:
//
//   noul   `noul` IS the probability of yes. Gate on it directly.
//   choice `confidence` is how concentrated the option distribution
//          is — it is NOT `probabilities[choice]`. Gate on it.
//   score  `confidence`, same meaning.
//
// A noul answer carries no confidence field at all; `answerProbability`
// below is what makes that difference explicit at each call site.

import { selectedProviderID } from "../llm/provider.ts";

/**
 * Every decision point in the runner. The union is the switch
 * namespace: `BOOP_DECISION_<NAME>` overrides the default below.
 */
export type DecisionName =
  // BOOP-91 — classify. `pr_type` gates the whole request; the
  // `skills` question rides in that same request, so it has no
  // switch of its own.
  | "pr_type"
  // BOOP-92 — validator.
  | "verdict"
  | "evidence"
  // BOOP-472 — the validator's external-fact citation question. It rides
  // the verdict request (no second call), but its policy entry is its own
  // so its threshold can be tuned apart from `evidence` and its
  // `BOOP_DECISION_EXTERNAL_CLAIM` switch can disable the gate alone.
  | "external_claim"
  // BOOP-317 — the independent adversary pass.
  | "adversary"
  // BOOP-93 — decisions behind prose stages.
  | "narrator_confidence"
  | "expert_severity"
  | "unparsed_finding"
  | "kill_borderline"
  // BOOP-94 — new decisions. All default-off.
  | "complexity"
  | "bot_bump"
  | "secret_guardrail"
  | "ste_meaning"
  // The polisher's per-span acceptance check. One noul per rewritten
  // span, batched into one request per iteration. It judges each
  // rewrite as it happens; `ste_meaning` stays the final whole-draft
  // gate on the draft the runner ships.
  | "ste_polish_accept"
  | "prior_findings_credit"
  | "summary_attribution"
  // BOOP-371 — the stage-completion verdict. Default-off.
  | "stage_verdict"
  // BOOP-1372 — the concern-bundle assignment. The plan asks the
  // Decisions API which concern bundle each contract the survey
  // named is reviewed under. The always-on bundle for the
  // contract's kind is added on top of the answer, so the answer
  // cannot drop a category the catalog marked mandatory.
  | "bundle_assignment"
  // BOOP-1376 — the packet completeness score. The plan asks the
  // Decisions API whether each packet answered its question
  // completely. A bad score earns one follow-up packet; it can never
  // drop a finding.
  | "packet_completeness"
  // BOOP-484 — the project-rule escalation severity and the
  // mined-rule promotion gate. Both default-off.
  | "rule_escalate"
  | "mined_rule_promote"
  // BOOP-533 — the interpreter's per-stage outcome criteria. The
  // deterministic stage gate is the default; Jev overrides when this
  // switch is on. Ships dark like every decision that adds behavior.
  | "workflow_outcome";

export type DecisionPolicy = {
  /** Whether the decision issues a request when nothing overrides it. */
  enabled: boolean;
  /**
   * The probability below which the answer is "no usable signal"
   * and the caller takes its fallback. Read by
   * `answerProbability` — never compared against a raw field here.
   */
  minConfidence: number;
  /**
   * Optional model override for this decision (BOOP-483). A cheap
   * binary question can route to a cheaper decision model while the
   * semantic ones stay on the default. `callDecisions` reads it last
   * in the model precedence — the call's own model and the run-wide
   * `ctx.decisionModel` pin (`resolveDecider` passes both through)
   * win over it, and a row without one gets
   * `DEFAULT_DECISION_MODEL`.
   *
   * Deliberately unset on every row today. Like a threshold, a
   * model move is tuning done against the recorded
   * `decisions:<name>` lens rows, not a hunch made in code.
   */
  model?: string;
};

/**
 * Per-decision defaults.
 *
 * BOOP-90 through BOOP-93 are like-for-like swaps of an existing
 * LLM question, so they default on; BOOP-94 adds behaviour that did
 * not exist and defaults off, matching `BOOP_VALIDATE_ENABLED` /
 * `BOOP_STE_LINT_ENABLED`.
 *
 * Thresholds start conservative. Raise them on the recorded
 * distribution, not on a hunch — a threshold that rejects most
 * answers silently disables the decision it guards.
 */
/**
 * The default threshold a workflow criterion gates on (BOOP-535).
 *
 * It lives here, in the runner's threshold table, rather than in the
 * definition schema, because a threshold is a calibration knob and
 * calibration belongs where an operator can read it: the same table
 * that holds the per-decision bars, in the same file, under the same
 * discipline (raise it on the recorded distribution, not on a hunch).
 *
 * A definition may override it per criterion or per workflow. This
 * value is what a criterion that overrides neither inherits.
 *
 * Declared above the policy table because the workflow-outcome row
 * uses it as its runner default.
 */
export const DEFAULT_CRITERION_THRESHOLD = 0.8;

export const DECISION_POLICY: Record<DecisionName, DecisionPolicy> = {
  pr_type: { enabled: true, minConfidence: 0.5 },
  verdict: { enabled: true, minConfidence: 0.5 },
  evidence: { enabled: true, minConfidence: 0.6 },
  // BOOP-472: the external-fact deletion gate, so the bar is conservative.
  // `x_<i>` is a four-way choice, where `confidence` means how concentrated
  // the distribution is; `evidence` is a noul, where the number is the
  // probability of yes. They stay separate entries so a routine change to
  // one threshold leaves the other where it was — editing this entry alone
  // does not move `evidence`, and the reverse holds too. The global
  // `BOOP_DECISION_MIN_CONFIDENCE` override is the exception: it applies
  // to every entry at once.
  //
  // The value starts at the `evidence` bar to preserve the behavior of the
  // first landing. No answer-level recorder persists `x_<i>` confidences
  // yet (the `decisions:verdict` lens row carries model/tokens/cost only),
  // so this is a code default until such a recorder exists.
  external_claim: { enabled: true, minConfidence: 0.6 },
  // BOOP-317: default-on like the validator; the asymmetry of a wrong
  // drop means a high bar. An AI-generated PR lowers it in code (not
  // here) because a hallucinated finding is the likelier failure.
  adversary: { enabled: true, minConfidence: 0.7 },
  narrator_confidence: { enabled: true, minConfidence: 0.5 },
  expert_severity: { enabled: true, minConfidence: 0.5 },
  unparsed_finding: { enabled: true, minConfidence: 0.5 },
  kill_borderline: { enabled: true, minConfidence: 0.5 },

  complexity: { enabled: false, minConfidence: 0.5 },
  bot_bump: { enabled: false, minConfidence: 0.7 },
  secret_guardrail: { enabled: false, minConfidence: 0.5 },
  ste_meaning: { enabled: false, minConfidence: 0.7 },
  // The polisher's span-level acceptance. Same bar as `ste_meaning`:
  // a rewrite has to be confidently faithful, not probably faithful.
  // The two answer different questions — this one asks about one
  // rewritten span against the text it replaced, `ste_meaning` asks
  // whether the shipped draft still says what the narrator's draft
  // said — so they keep their own thresholds.
  ste_polish_accept: { enabled: false, minConfidence: 0.7 },
  prior_findings_credit: { enabled: false, minConfidence: 0.5 },
  summary_attribution: { enabled: false, minConfidence: 0.6 },
  // BOOP-371: the stage-completion verdict. It adds a decision the
  // pipeline did not make before, so it ships dark: with the switch
  // off, no request is issued and every stage keeps the verdict its
  // gate gave it.
  stage_verdict: { enabled: false, minConfidence: 0.5 },

  // BOOP-1372: the concern-bundle assignment. It is on by default
  // because it is a like-for-like sibling of `pr_type`: the same
  // client, the same choice-question shape, the same fail-open
  // posture (a failed request leaves every contract with its
  // always-on bundle and the run continues). The plan carries no
  // feature flag by decision — the epic's fail-open path is the
  // dispatch that runs today — so the switch here is the ordinary
  // per-decision knob, not a gate on the plan.
  //
  // The bar is `pr_type`'s: the answer is a routing decision, and a
  // low-confidence one contributes no bundle while the always-on
  // bundle still stands. Raising it on the recorded
  // `decisions:bundle_assignment` rows, not on a hunch.
  bundle_assignment: { enabled: true, minConfidence: 0.5 },

  // BOOP-1376: the packet completeness score. It is on by default
  // for the same reason `bundle_assignment` is: the score only exists
  // on the plan path, so today's dispatch (no packets) is untouched,
  // and the switch here is the ordinary per-decision knob rather than
  // a gate on the plan.
  //
  // The bar is `bundle_assignment`'s. The polarity is inverted: the
  // answer is the probability that the packet WAS complete, so a
  // score below the bar is the one that escalates. The score's only
  // power is to ask for one more pass, so the bar is the neutral one
  // rather than a high one — a score the runner cannot read escalates
  // nothing at all, and a low bar costs a follow-up, never a finding.
  packet_completeness: { enabled: true, minConfidence: 0.5 },

  // BOOP-484: both gate something the pipeline did not ask before,
  // so both ship dark, and both sit at a high bar. A wrong
  // escalation posts a Blocking comment a human reads as a
  // requirement; an unpromoted rule costs one lost suggestion.
  rule_escalate: { enabled: false, minConfidence: 0.7 },
  mined_rule_promote: { enabled: false, minConfidence: 0.7 },
  // BOOP-533: this row is the switch and the runner's default bar. A
  // criterion's own threshold, then the definition's, win over it;
  // the row is what a definition that names neither inherits.
  workflow_outcome: { enabled: false, minConfidence: DEFAULT_CRITERION_THRESHOLD },
};

/**
 * The bounds a tenant may set a criterion's threshold within
 * (BOOP-552).
 *
 * The floor is the runner's own lowest bar: the per-decision
 * thresholds in the table above start at 0.5, and a criterion gate
 * below that would accept more than it rejects. The ceiling is 0.95
 * because a gate at 0.99 never fires on a real answer, and a gate
 * that never fires is not a gate — it is a criterion that reports
 * itself as unmet forever.
 *
 * The default sits between them, and it is the value a criterion with
 * no threshold of its own inherits.
 *
 * A tenant may change a criterion's threshold inside these bounds.
 * The dimension, the stage structure and a platform-owned criterion's
 * wording are the platform's.
 */
export const CRITERION_THRESHOLD_FLOOR = 0.5;
export const CRITERION_THRESHOLD_CEILING = 0.95;

/**
 * Clamp a threshold into the bounds.
 *
 * A value that is not a number at all takes the default rather than
 * the floor: a malformed value is a missing value, and a missing value
 * is the default.
 */
export function clampCriterionThreshold(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CRITERION_THRESHOLD;
  return Math.min(
    CRITERION_THRESHOLD_CEILING,
    Math.max(CRITERION_THRESHOLD_FLOOR, value),
  );
}

/** `pr_type` → `BOOP_DECISION_PR_TYPE`. */
export function decisionEnvKey(name: DecisionName): string {
  return `BOOP_DECISION_${name.toUpperCase()}`;
}

/**
 * Is this decision armed?
 *
 * `BOOP_DECISIONS_ENABLED=0` is the module-wide brake and wins over
 * every per-decision switch. `BOOP_DECISION_<NAME>` then overrides
 * the table default, so a new decision can be turned on for one
 * Job without a code change.
 *
 * The brake means "issue no request", which is a FAILURE for the
 * like-for-like swaps (BOOP-91/BOOP-88 return their unknown /
 * fail-forward answer) and a no-op for the backstops in BOOP-93,
 * which already fall back to today's behaviour. Flipping it during
 * an incident degrades routing loudly — every classification goes
 * `unknown` — rather than silently. That is the intended posture:
 * a loud routing fallback beats a half-migrated pipeline.
 */
export function isDecisionEnabled(
  name: DecisionName,
  env: Record<string, string | undefined>,
): boolean {
  if (env.BOOP_DECISIONS_ENABLED === "0") return false;
  // The Decisions client calls OpenRouter's API directly, so it is
  // armed only when OpenRouter is the model provider. On any other
  // provider it stays off even with a per-decision `=1`, and the
  // handshake logs that once per run.
  if (selectedProviderID(env) !== "openrouter") return false;
  const override = env[decisionEnvKey(name)];
  if (override === "1" || override === "true") return true;
  if (override === "0" || override === "false") return false;
  return DECISION_POLICY[name].enabled;
}

/** The configured threshold for a decision, honouring the global override. */
export function minConfidenceFor(
  name: DecisionName,
  env: Record<string, string | undefined>,
): number {
  const raw = env.BOOP_DECISION_MIN_CONFIDENCE;
  if (typeof raw === "string" && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) return parsed;
  }
  return DECISION_POLICY[name].minConfidence;
}

/**
 * What a threshold is read from.
 *
 * A `DecisionAnswer` as the client parsed it, or the partial
 * shape a call site holds before it has narrowed — `answers[id]`
 * is `DecisionAnswer | undefined` under `noUncheckedIndexedAccess`,
 * and `classify.ts` gates a bare `{ type, confidence }` it built
 * itself. The discriminant is the union of the three primitives
 * the API defines, not `string`, so a fourth arm cannot pass as a
 * type-legal answer the client would never parse.
 */
export type ThresholdAnswer =
  | {
      type: "noul" | "choice" | "score";
      noul?: number;
      confidence?: number;
      probabilities?: Record<string, number>;
      choice?: string;
    }
  | null
  | undefined;

/**
 * The single number a threshold is compared against, or null when
 * the answer carried none.
 *
 * For a noul that is `noul` itself — the probability of yes, with
 * no separate confidence to read. For choice and score it is
 * `confidence`, falling back to the probability of the selected
 * option so a bare `choice` answer (no distribution) is still
 * gateable rather than silently accepted.
 */
export function answerProbability(
  answer: ThresholdAnswer,
): number | null {
  if (!answer) return null;
  if (answer.type === "noul") {
    return typeof answer.noul === "number" ? answer.noul : null;
  }
  if (typeof answer.confidence === "number") return answer.confidence;
  const selected = answer.probabilities?.[answer.choice ?? ""];
  return typeof selected === "number" ? selected : null;
}

/**
 * Did this answer clear its policy threshold?
 *
 * An answer with no readable probability is treated as NOT
 * clearing it. That is the fail-forward direction every call site
 * already implements, and the alternative — reading an absent
 * field as 0 — would make "the provider said nothing" and "the
 * provider said no" the same event.
 */
export function clearsThreshold(
  answer: ThresholdAnswer,
  name: DecisionName,
  env: Record<string, string | undefined>,
): boolean {
  const probability = answerProbability(answer);
  if (probability === null) return false;
  return probability >= minConfidenceFor(name, env);
}