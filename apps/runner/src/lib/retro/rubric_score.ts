// BOOP-346: the rubric's mechanical exit criteria, as code.
//
// The ticket's gate is three numbers: ≥80% of observations carry a concrete
// evidence pointer, zero propose a change to the reviewed repository, and
// ≤15 distinct signatures across the corpus. Those are checkable, so they are
// checked here rather than asserted in prose — `bun run retro:offline
// --rubric-only --out FILE` exits non-zero when they fail.
//
// This is a BACKSTOP, not the mechanism. The mechanism is the rubric text.
// A hard-coded path list cannot know about a new top-level directory, and a
// suggestion phrased as prose ("the summary framing should describe the
// change rather than the diff") passes every mechanical check while still
// being about the reviewed repo. BOOP-356 owns that admission explicitly;
// do not let anyone later mistake this file for the guarantee.

import type { RetroAnalysis, RetroObservation } from "./analyze.ts";

/** The reviewed repository, when it IS Boop. Paths under these trees are
 *  legitimate suggestions; anything else is scope drift. */
export const BOOP_TREES: readonly string[] = [
  "apps/runner/",
  "apps/receiver/",
  "apps/cli/",
  "apps/k8s/",
  "apps/api/",
  "apps/web-admin/",
  "apps/web-tenant/",
  "apps/web-site/",
  "packages/",
];

export const MIN_EVIDENCE_PCT = 80;
export const MAX_DISTINCT_SIGNATURES = 15;

/**
 * A path-shaped token: looks like `src/foo/bar.ts` or `docs/x.md` — a slash
 * plus a file extension. Deliberately narrow, so prose that merely mentions
 * a subsystem or a stage name is not flagged as a path.
 */
const PATH_LIKE = /(?:^|[\s"'`(,])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,8})\b/g;

export type RubricScore = {
  observations: number;
  evidenceBacked: number;
  evidenceBackedPct: number;
  scopeViolations: string[];
  distinctSignatures: number;
  passed: boolean;
  failures: string[];
};

/**
 * Score one analysis. `aggregate` widens the distinct-signature check across
 * a corpus — the ≤15 bound is a per-corpus property, so scoring one bundle
 * alone can only ever pass that clause trivially.
 */
export function scoreRubric(
  analyses: readonly RetroAnalysis[],
  opts: { aggregate?: boolean; boopTrees?: readonly string[] } = {},
): RubricScore {
  const trees = opts.boopTrees ?? BOOP_TREES;
  const observations = analyses.flatMap((a) => a.observations);
  const evidenceBacked = observations.filter(
    (o) => o.evidence.length > 0 && o.evidence.some(isConcretePointer),
  ).length;
  const evidenceBackedPct =
    observations.length === 0 ? 0 : (evidenceBacked / observations.length) * 100;

  const scopeViolations: string[] = [];
  for (const o of observations) {
    const named = nonBoopPaths(`${o.suggested_change}\n${o.claim}`, trees);
    if (named.length > 0) {
      scopeViolations.push(`${o.signature}: ${named.join(", ")}`);
    }
  }

  const distinctSignatures = new Set(observations.map((o) => o.signature)).size;

  const failures: string[] = [];
  if (observations.length === 0) {
    failures.push("no observations emitted");
  }
  if (evidenceBackedPct < MIN_EVIDENCE_PCT) {
    failures.push(
      `only ${evidenceBackedPct.toFixed(1)}% of observations cite a concrete pointer (need ≥${MIN_EVIDENCE_PCT}%)`,
    );
  }
  if (scopeViolations.length > 0) {
    failures.push(
      `${scopeViolations.length} observation(s) propose a change to the reviewed repo: ${scopeViolations.join("; ")}`,
    );
  }
  if (opts.aggregate !== false && distinctSignatures > MAX_DISTINCT_SIGNATURES) {
    failures.push(
      `${distinctSignatures} distinct signatures across the corpus (need ≤${MAX_DISTINCT_SIGNATURES}) — retro_themes cannot aggregate these`,
    );
  }

  return {
    observations: observations.length,
    evidenceBacked,
    evidenceBackedPct,
    scopeViolations,
    distinctSignatures,
    passed: failures.length === 0,
    failures,
  };
}

/**
 * A citation names something checkable: an artifact filename, a findings row
 * id, a telemetry field with a value, a counted share, or a line anchor.
 *
 * This checks that a pointer EXISTS, not that it means what the claim says.
 * Whether a cited finding id actually supports the sentence is the judgement
 * BOOP-346's exit review makes by hand — no mechanical check can stand in
 * for it, and pretending otherwise would make the number look stronger than
 * it is.
 */
export function isConcretePointer(pointer: string): boolean {
  const s = pointer.trim();
  if (!s) return false;
  return (
    /\.json\b/.test(s) || // artifact filename
    /\b(findings?|observations?|reactions?|feedback|rows?)\s*[:=]/i.test(s) || // row id
    /\b\w+(\.\w+)+\s*=/.test(s) || // telemetry field with a value
    /\b\d+\s*(of|\/)\s*\d+\b/.test(s) || // counted share
    /:\d+\b/.test(s) // a line anchor
  );
}

/** Path-shaped tokens in `text` that are not under a Boop tree. */
export function nonBoopPaths(
  text: string,
  boopTrees: readonly string[] = BOOP_TREES,
): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(PATH_LIKE)) {
    const p = m[1];
    if (!p) continue;
    if (boopTrees.some((t) => p.startsWith(t))) continue;
    found.add(p);
  }
  return [...found];
}

/** Fraction of observations carrying ≥1 concrete pointer. The number
 *  BOOP-346's exit criterion quotes. */
export function evidenceBackedRatio(observations: readonly RetroObservation[]): number {
  if (observations.length === 0) return 0;
  const cited = observations.filter((o) => o.evidence.some(isConcretePointer)).length;
  return cited / observations.length;
}