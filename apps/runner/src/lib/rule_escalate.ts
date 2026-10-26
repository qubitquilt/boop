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

import type { Finding } from "../types.ts";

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

// escalateFindings walks the kill-filter output and re-tags
// findings whose bodies violate SKILL.md's payload-emoji
// rule. Returns the (possibly mutated) findings list plus a
// small report the caller can log.
export function escalateFindings(
  findings: Finding[],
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
    if (
      f.severity !== "blocking" &&
      EMOJI_CODEPOINT_RE.test(f.body) &&
      typeof f.path === "string" &&
      CODE_PATH_RE.test(f.path) &&
      Number.isInteger(f.line) &&
      STRING_LITERAL_HINT_RE.test(f.body)
    ) {
      escalated += 1;
      if (samples.length < 5) {
        samples.push({
          id: f.id,
          path: f.path,
          line: f.line as number,
          reason: "SKILL.md: emoji in code payload (chrome-only, no emote exception)",
        });
      }
      out.push({
        ...f,
        severity: "blocking",
        body:
          `${f.body}\n\n` +
          `> **Escalated to Blocking by runner:** SKILL.md says "No emoji in any comment body. Emoji belongs only in chrome — the status thread, the review header, the README — not in user-visible payloads." The 🐾 here is in a code path that builds a payload string; strip all emoji from payloads; there is no emote exception for user-visible strings.`,
      });
      continue;
    }
    out.push(f);
  }
  return { findings: out, report: { examined: findings?.length || 0, escalated, samples } };
}
