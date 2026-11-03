// The pre-existing section's presentation (BOOP-471, split from
// preexisting.ts on PR #835 review round 7, F1): the summary stage's
// labeled section is the one consumer of this copy, so wording changes
// no longer land beside the matcher, the stamp predicate, or the
// logger. The predicate and the gate stay in preexisting.ts; this
// module owns the heading, the explainer, the bullets, and the dedupe
// guard, and imports nothing from it.

import type { Finding } from "../types.ts";

// PREEXISTING_HEADING is the summary section's heading, and the dedupe
// marker: the summary stage checks the exact heading line before it
// appends, so a retried summary stage can never stack the section. The
// wording states only what the mechanism knows — the flagged code is
// unchanged at the base commit — and no causal claim: the gate cannot
// tell a pre-existing defect from one the PR exacerbates (PR #832's
// golden-miss analysis counts 14 `exacerbated-by-pr` golden TPs).
export const PREEXISTING_HEADING =
  "Pre-existing code (unchanged at the base commit; this PR may still worsen its behavior)";

// The explainer under a created heading. Same discipline as the
// heading: mechanism facts only. The gate matched text; the code is
// unchanged at base; the match is not a semantic proof; the PR may
// still worsen the unchanged code's behavior. Nothing about who
// introduced the defect.
const PREEXISTING_EXPLAINER =
  "The mechanical gate matched the flagged code against the file at the base commit. " +
  "The code is unchanged at base. " +
  "The match is a text comparison, not a semantic proof. " +
  "The PR may still worsen the behavior of the unchanged code. " +
  "Each finding below is a note under that label.";

// preExistingBullet renders one demoted finding: the finding id (the
// canonical id findings.json's pre_existing array keys on), the path —
// never a `path:line`, so postReview's placement check leaves the
// section intact — and the title, falling back to the body's first
// line, capped the way the unanchored fold caps a body.
function preExistingBullet(f: Finding): string {
  const idPart = f?.id ? `\`${f.id}\` ` : "";
  const pathPart = f?.path ? `(${f.path}) ` : "";
  const text = (
    (f?.title || "").trim() ||
    ((f?.body || "").split("\n")[0] ?? "").trim()
  ).slice(0, 300);
  return `- ${idPart}${pathPart}${text}`;
}

/**
 * renderPreExistingSection renders the demoted findings as the
 * summary's labeled section. The parameter is widened to match the
 * stamped predicate's shape (an undefined list is the empty answer —
 * PR #835 review round 8), so the caller's optional-chaining does not
 * turn the guard into dead code. Empty string when there is nothing to
 * demote — the section never renders to say "nothing".
 */
export function renderPreExistingSection(
  findings: Finding[] | undefined,
): string {
  if (!findings || findings.length === 0) return "";
  return [
    `## ${PREEXISTING_HEADING}`,
    "",
    PREEXISTING_EXPLAINER,
    "",
    ...findings.map(preExistingBullet),
  ].join("\n");
}

/**
 * hasPreExistingSection reports whether the summary already carries the
 * section — the summary stage's dedupe guard, the same shape
 * hasSelectionFooter uses for the coverage footer.
 */
export function hasPreExistingSection(summary: string | undefined): boolean {
  if (!summary) return false;
  return summary
    .split("\n")
    .some((l) => l.trim() === `## ${PREEXISTING_HEADING}`);
}
