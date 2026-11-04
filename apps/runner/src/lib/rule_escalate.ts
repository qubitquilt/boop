// Project-rule severity escalator.
//
// Mechanical post-kill-filter pass that re-evaluates each
// surviving finding's severity against the project's own
// SKILL.md rules. Findings whose bodies violate a stated
// project rule get escalated to Blocking so the dashboard
// (and the maintainer scanning findings.json) sees them
// above the noise floor.
//
// Today this catches one specific pattern — emoji in
// code-payload positions, where the payload is a string
// literal that gets posted to GitHub as a comment / reply.
// The boop-210 incident (2026-08-29) caught the 🐾 emoji
// in `rateLimitReply` (handler.go:789). The SKILL.md at
// apps/k8s/base/runner-config/skills/boop/SKILL.md says:
//
//   "No emoji in any comment body. Emoji belongs only
//    in chrome — the status thread, the review header,
//    the README — not in user-visible payloads."
//
// The reviewer LLM downgraded this to "Optional / keep if
// intentional" because the 🐾 looks like product voice.
// SKILL.md says it is a payload rule. The escalator
// promotes such findings to Blocking so the triage table
// is honest about which findings the project treats as
// merge-blockers.
//
// Detection shape (heuristic, narrow on purpose):
//   - body contains at least one emoji code-point
//     (U+1F300..U+1FAFF, 🐾 is U+1F43E; also U+2600..U+27BF
//     and a few ASCII stand-ins like *wags*)
//   - path matches `^apps/...` or `^internal/...` (code
//     paths whose payloads reach end users via Sprintf,
//     return values, etc.)
//   - body context suggests a string literal — the
//     substring `Sprintf`, `return `, `body :=`, `:= fmt`,
//     `f"`, `f'` appears within ~80 chars of the emoji
//
// The string-literal heuristic keeps the escalator from
// promoting a finding about emoji in the README's chrome
// (which is correct usage) or in a comment that already
// documents the rule.
//
// BOOP-484: a typed question can answer what the heuristic only
// approximates — "is this severity right for this change?" — so the
// `rule_escalate` decision sits in front of the regex, default off.
// The regex is the fallback, not the other way round: it decides
// every finding the decision did not clearly answer, and it decides
// all of them whenever the switch is off.

import { SEVERITY_ORDER, type Ctx, type Deps, type Finding, type Severity } from "../types.ts";
import { TIER_WORD } from "./table_row.ts";
import { isDecisionEnabled } from "./decisions/policy.ts";
import { decideRuleEscalation } from "./decisions/new.ts";

// EMOJI_CODEPOINT_RE matches a single non-ASCII emoji code
// point. We intentionally don't try to match the full
// emoji grapheme cluster — one code point is enough to
// signal "emoji present" and the regex's narrow scope
// keeps the test surface small.
const EMOJI_CODEPOINT_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

// ASCII stand-ins like *wags tail* are fine on their own
// — we only escalate when the body contains an actual
// emoji code point, which SKILL.md prohibits.
const CODE_PATH_RE = /^(apps|internal)\//;

const STRING_LITERAL_HINT_RE =
  /\b(Sprintf|fmt\.Sprintf|return\s+fmt|body\s*[:=]|return\s+`|`[A-Z][^`]{0,80}`|f["'][^"']{0,80}["'])\b/;

export type EscalateReport = {
  examined: number;
  escalated: number;
  // Sample of the escalations for the run log. The finding
  // set is small (≤ ~10) so showing every one is cheap.
  samples: Array<{ id: string; path: string; line: number; reason: string }>;
};

const REGEX_REASON =
  "SKILL.md: emoji in code payload (chrome-only, no emote exception)";

const DECIDED_REASON =
  "SKILL.md payload rule; severity chosen by the rule_escalate decision";

// The note appended to an escalated body. Written once so the regex
// path and the decision path cannot drift into two notices that read
// differently in the same posted comment.
//
// The second sentence is worded as the runner's judgment, not as a
// fact about the line: the regex is a loose heuristic and the
// decision names a tier from a bounded body, so neither path may
// state as fact what it only judged.
const ESCALATION_NOTE =
  `SKILL.md says "No emoji in any comment body. Emoji belongs only in chrome — the status thread, the review header, the README — not in user-visible payloads." ` +
  `The runner judged this body to be emoji in a user-visible payload, not chrome; strip all emoji from payloads; there is no emote exception for user-visible strings.`;

/**
 * Does the regex say this finding violates the payload-emoji rule?
 *
 * The heuristic, and the fallback for every finding the
 * `rule_escalate` decision does not answer (BOOP-484). Callers pass
 * a finding they have already checked for `body`.
 */
function triggersEscalation(f: Finding): boolean {
  return (
    f.severity !== "blocking" &&
    EMOJI_CODEPOINT_RE.test(f.body) &&
    typeof f.path === "string" &&
    CODE_PATH_RE.test(f.path) &&
    Number.isInteger(f.line) &&
    STRING_LITERAL_HINT_RE.test(f.body)
  );
}

/** Is `candidate` higher on the ladder than `current`? Most severe first. */
function isPromotion(current: Severity, candidate: Severity): boolean {
  const from = SEVERITY_ORDER.indexOf(current);
  const to = SEVERITY_ORDER.indexOf(candidate);
  return from >= 0 && to >= 0 && to < from;
}

function escalationNote(severity: Severity): string {
  // TIER_WORD is the runner's canonical tier spelling; table_row.ts
  // owns it, and an unknown tier falls back to the raw value rather
  // than rendering "undefined" in a posted comment.
  return `\n\n> **Escalated to ${TIER_WORD[severity] ?? severity} by runner:** ${ESCALATION_NOTE}`;
}

/**
 * One pass over the kill-filter output.
 *
 * `chosen` carries the severities the `rule_escalate` decision
 * cleared, keyed by finding id. A finding the decision answered is
 * tagged with the severity it named; every other finding is decided
 * by the regex, which is what every run before BOOP-484 did.
 */
function escalatePass(
  findings: Finding[],
  chosen: ReadonlyMap<string, Severity>,
): { findings: Finding[]; report: EscalateReport } {
  const samples: EscalateReport["samples"] = [];
  let escalated = 0;
  const out: Finding[] = [];
  for (const f of findings || []) {
    // BOOP-360: a verified non-issue is not a defect claim, so no
    // payload rule can "violate" it into a higher tier. Escalating
    // one would mislabel a verification receipt as a Blocking finding.
    if (f?.kind === "non-issue") {
      out.push(f);
      continue;
    }
    if (!f || !f.body) {
      out.push(f);
      continue;
    }
    const decided = chosen.get(f.id);
    if (decided !== undefined) {
      // The decision is authoritative: it named the tier this
      // finding should carry, and the regex never second-guesses
      // an answer it has. Naming the tier the expert already
      // reported is an answer too — it says "no escalation here".
      //
      // It is an escalation when that tier is higher, and a
      // de-escalation when it is lower — a confident "this is not
      // a Blocking finding" is exactly the false positive the
      // regex cannot tell apart. Only a promotion is counted, and
      // only a promotion is annotated: a de-escalated finding is
      // not a rule violation, so it ships as the expert wrote it.
      // An equal tier is the same shape: the regex flagged the
      // finding, the model judged the reported tier right, and the
      // note — which marks severity changes only — stays off.
      const promotion = isPromotion(f.severity, decided);
      if (promotion) {
        escalated += 1;
        if (samples.length < 5) {
          samples.push({
            id: f.id,
            path: f.path ?? "",
            line: f.line ?? 0,
            reason: DECIDED_REASON,
          });
        }
      }
      out.push({
        ...f,
        severity: decided,
        body: promotion ? `${f.body}${escalationNote(decided)}` : f.body,
      });
      continue;
    }
    if (triggersEscalation(f)) {
      escalated += 1;
      if (samples.length < 5) {
        samples.push({
          id: f.id,
          path: f.path ?? "",
          line: f.line ?? 0,
          reason: REGEX_REASON,
        });
      }
      out.push({
        ...f,
        severity: "blocking",
        body: `${f.body}${escalationNote("blocking")}`,
      });
      continue;
    }
    out.push(f);
  }
  return { findings: out, report: { examined: findings?.length || 0, escalated, samples } };
}

// The mechanical half of the escalator: walks the kill-filter output
// and re-tags findings whose bodies violate SKILL.md's payload-emoji
// rule, returning the (possibly mutated) findings plus a small
// report the caller can log. It never consults the decision.
//
// `escalateFindingsWithDecision` is the production entry point: with
// its switch off the result is exactly this pass, and it is what
// that function falls back to whenever the decision says nothing.
// Exported because the unit tests pin the regex behavior on its own.
export function escalateFindingsRegexOnly(
  findings: Finding[],
): { findings: Finding[]; report: EscalateReport } {
  return escalatePass(findings, new Map());
}

/**
 * The same pass, with the `rule_escalate` decision in front of it.
 *
 * Default off. With `BOOP_DECISION_RULE_ESCALATE` unset no request
 * is issued and the result is byte-for-byte what
 * `escalateFindingsRegexOnly` returns.
 *
 * `summary` is the walkthrough's account of the change; the file set
 * is read from `ctx.scope.changedFiles` when it resolved, otherwise
 * `ctx.changedPaths`. Only findings the regex already
 * flagged are asked about — the decision judges a violation, it does
 * not go looking for one — so a run whose findings are all clean
 * still costs zero calls.
 */
export async function escalateFindingsWithDecision(
  findings: Finding[],
  summary: string | undefined,
  ctx: Ctx,
  deps: Deps,
): Promise<{ findings: Finding[]; report: EscalateReport }> {
  const chosen = new Map<string, Severity>();
  if (isDecisionEnabled("rule_escalate", deps?.env ?? {})) {
    const candidates = (findings || []).filter(
      (f) => f && f.body && f.kind !== "non-issue" && triggersEscalation(f),
    );
    if (candidates.length > 0) {
      for (const [id, severity] of await decideRuleEscalation(
        candidates,
        summary,
        ctx,
        deps,
      )) {
        chosen.set(id, severity);
      }
    }
  }
  return escalatePass(findings, chosen);
}
