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
//      line-specific noise. Exception (BOOP-360 /
//      ADR-RETRO-C-04): a finding stamped `kind: "non-issue"`
//      is a verified non-issue, not an orphan — it survives
//      and renders in the summary's Non-Issues section.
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

import type { Finding, RetroRejectStage } from "../types.ts";

export type KillFilterResult = {
  findings: Finding[];
  rejected: Finding[];
  rejectedCount: number;
  keptCount: number;
  // BOOP-360: verified non-issues that survived the no-anchor
  // exemption. Counted apart from `keptCount` so the ratio
  // panels compute emitted/kept over findings only — a verified
  // non-issue is not a kept finding, and counting it as one
  // would flatter the suppression ratio.
  nonIssueCount: number;
};

// --- BOOP-73: sibling test-gap consolidation signal ---------------------
//
// When the same gap class ("no coverage test") recurs across
// sibling surfaces in the same subsystem, N findings flood the
// table, the inlines, and the ledger with one observation
// repeated (canon#5: 3 of 5 posted findings were the same
// "isolation/coverage matrix is untested" theme at different
// anchors). This is a PRESENTATION signal, not a rejection:
// the detector flags sibling clusters so the narrator renders
// one row whose Summary lists every surface. No semantic/ML
// clustering — mechanical title shape + parent directory only.

export type TestGapCluster = {
  theme: "test-gap";
  // The shared severity (clusters never span severities).
  severity: string;
  // The sibling surfaces' paths (the parent directory they
  // share is implied).
  paths: string[];
  // The finding ids in the cluster, in input order.
  ids: string[];
};

// A title describes a test/coverage gap when it names the
// topic AND a lack cue — "no coverage test", "route matrix
// untested", "LoadByTags coverage unverified". Titles that
// merely mention tests ("add tests for the retry path") are
// not gaps.
const TEST_GAP_TOPIC_RE = /\b(test|tests|testing|coverage|tested|covered)\b/i;
const TEST_GAP_LACK_RE =
  /\b(no|not|missing|untested|uncovered|unverified|without|lacks?|absent)\b/i;

export function isTestGapTitle(title: string): boolean {
  return TEST_GAP_TOPIC_RE.test(title || "") && TEST_GAP_LACK_RE.test(title || "");
}

// The parent directory of a repo-relative POSIX path. "" for a
// bare filename ("server.go" → "").
function parentDir(p: string): string {
  const idx = (p || "").lastIndexOf("/");
  return idx === -1 ? "" : p.slice(0, idx);
}

// detectTestGapClusters groups kept findings by
// (severity, parent directory) and returns the groups of ≥ 3
// whose every member carries a test-gap title. First-seen
// group order; member order follows the input.
export function detectTestGapClusters(findings: Finding[]): TestGapCluster[] {
  const groups = new Map<string, Finding[]>();
  for (const f of findings || []) {
    if (!f || !f.path || !isTestGapTitle(f.title || "")) continue;
    const key = `${f.severity || "info"}\u0000${parentDir(f.path)}`;
    const bucket = groups.get(key) || [];
    bucket.push(f);
    groups.set(key, bucket);
  }
  const out: TestGapCluster[] = [];
  for (const [key, members] of groups) {
    if (members.length < 3) continue;
    const severity = key.split("\u0000")[0] || "info";
    out.push({
      theme: "test-gap",
      severity,
      paths: members.map((f) => f.path as string),
      ids: members.map((f) => f.id as string),
    });
  }
  return out;
}

const MIN_BODY_WORDS = 5;

// isUnderweightBody is the underweight-body rule as one owner: the kill
// filter applies it here, and the trap pass's validation (BOOP-380, PR
// #738 review F1) applies it to the model's RAW body before the
// finding's provenance note is appended — the note is provenance, not
// content, and must not buy a stub past the gate. A second spelling of
// "< 5 words" outside this module would drift from the gate.
export function isUnderweightBody(body: string | undefined): boolean {
  return countWords(body || "") < MIN_BODY_WORDS;
}

export function killFilter(findings: Finding[]): KillFilterResult {
  const accepted: Finding[] = [];
  const rejected: Finding[] = [];
  let nonIssues = 0;

  for (const f of findings || []) {
    if (!f || !f.id) {
      // No id = not even worth logging; silently drop.
      continue;
    }
    // BOOP-360 / ADR-RETRO-C-04: the no-anchor rule gains an exemption
    // for a verified non-issue, whose anchor is the file it verifies.
    // #1366: a finding positively attributed to an earlier stack PR also
    // survives without an inline anchor — it renders in the runner-owned
    // "Findings in earlier stack PRs" summary section and posts no
    // inline comment.
    const unanchored = !f.path || !Number.isInteger(f.line);
    if (unanchored && f.kind !== "non-issue" && f.stackOrigin?.kind !== "ancestor") {
      rejected.push(tagRejected(f, "no path:line", "kill_filter.no_anchor"));
      continue;
    }
    if (isUnderweightBody(f.body)) {
      rejected.push(
        tagRejected(f, `body under ${MIN_BODY_WORDS} words`, "kill_filter.too_short"),
      );
      continue;
    }
    if (f.kind === "non-issue") nonIssues += 1;
    accepted.push(f);
  }

  return {
    findings: accepted,
    rejected,
    // keptCount is findings only (BOOP-360): `findings` carries the
    // non-issues so the pipeline can route them, but the kept tally —
    // the number the run log and the ratio panels read — excludes
    // them. emitted == keptCount + nonIssueCount + rejectedCount.
    keptCount: accepted.length - nonIssues,
    nonIssueCount: nonIssues,
    rejectedCount: rejected.length,
  };
}

// tagRejected stamps both the human-readable reason and the
// machine-readable stage (BOOP-96). The reason is what a retrospective
// quotes; the stage is what it groups by. They are set together so the two
// can never disagree.
function tagRejected(
  f: Finding,
  reason: string,
  stage: RetroRejectStage,
): Finding {
  return {
    ...f,
    body: f.body || "",
    // Don't mutate the input; the runner POSTs both
    // groups to the receiver and the dashboard reads
    // the rejected_reason column from the rejection
    // rows.
    rejected_reason: reason,
    reject_stage: stage,
  } as Finding & { rejected_reason: string };
}

function countWords(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length;
}