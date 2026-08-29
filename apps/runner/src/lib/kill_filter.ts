// Kill filter (mechanical pre-narrate gate).
//
// QUB-146 / pilot acceptance: a multi-expert pipeline
// emits more findings, not fewer. Without a mechanical
// threshold, signal-to-noise decays as you add lenses.
// The kill filter is the runner's mechanical equivalent
// of the Enforcer's §7: a finding survives only if it
// clears every check. The LLM is still the source of
// truth for which findings exist; the runner is the gate
// for which findings survive.
//
// Rules (deterministic, no LLM call):
//   1. Drop findings with no path AND no line (orphans).
//      Cross-cutting findings (architecture, docs) are
//      captured separately; the kill filter is for
//      line-specific noise.
//   2. Drop findings whose body is shorter than 5 words.
//      Almost always noise (the LLM produced a stub).
//
// "Same (path, line) dedup" is intentionally NOT here —
// gather's id-based dedup already removes duplicates
// across experts at the source. The kill filter is a
// mechanical threshold, not a content merger; the meta-
// review's re-dispatch is the layer that replaces an
// expert's findings with new ones when the meta-reviewer
// disagrees. Folding dedup into the kill filter would
// suppress a legitimate re-pass replacement.
//
// Survivors are tagged posted=true; rejections are
// tagged posted=false + rejected_reason. The runner
// POSTs the full list (survivors + rejections) to the
// receiver so the dashboard's "kill filter ratio" panel
// can compute emitted/kept per lens.

import type { Finding } from "../types.ts";

export type KillFilterResult = {
  findings: Finding[];
  rejected: Finding[];
  rejectedCount: number;
  keptCount: number;
};

const MIN_BODY_WORDS = 5;

export function killFilter(findings: Finding[]): KillFilterResult {
  const accepted: Finding[] = [];
  const rejected: Finding[] = [];

  for (const f of findings || []) {
    if (!f || !f.id) {
      // No id = not even worth logging; silently drop.
      continue;
    }
    if (!f.path || !Number.isInteger(f.line)) {
      rejected.push(tagRejected(f, "no path:line"));
      continue;
    }
    const words = countWords(f.body || "");
    if (words < MIN_BODY_WORDS) {
      rejected.push(tagRejected(f, `body under ${MIN_BODY_WORDS} words`));
      continue;
    }
    accepted.push(f);
  }

  return {
    findings: accepted,
    rejected,
    keptCount: accepted.length,
    rejectedCount: rejected.length,
  };
}

function tagRejected(f: Finding, reason: string): Finding {
  return {
    ...f,
    body: f.body || "",
    // Don't mutate the input; the runner POSTs both
    // groups to the receiver and the dashboard reads
    // the rejected_reason column from the rejection
    // rows.
    rejected_reason: reason,
  } as Finding & { rejected_reason: string };
}

function countWords(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length;
}