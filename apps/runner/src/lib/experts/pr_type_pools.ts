// PR-type → default skill ranking.
//
// The fallback dispatch pool for a PR type, used by
// `pickExperts` (via `defaultRankedForType`) when the
// classifier returns no ranked list. Each list names the three
// most relevant skills for the type; every entry must exist in
// the registry (classify.test.ts asserts this so a rename that
// misses the pool fails CI).
//
// BOOP-49: the runtime source of truth is now the receiver's
// `pr_type_experts` table, threaded to the Job as
// `BOOP_PR_TYPE_EXPERTS_JSON`; this static map is the fallback
// shape for a runner without the env (local reviews, tests,
// pre-292d receivers). `apps/runner/scripts/gen-skill-index.ts`
// emits the receiver's seed fixture from this map, so an edit
// here regenerates the fixture and the two cannot drift.
//
// This module is deliberately pure (no imports, no side
// effects) so the generator can import it without pulling in
// the classifier's runtime dependencies.
export const PR_TYPE_DEFAULT_POOLS: Record<string, string[]> = {
  // A fix to broken behaviour: did the fix reintroduce the bug
  // via a fallback, does the end-to-end scenario work, and does
  // a test actually protect the regression.
  "bug-fix": ["silent-fallbacks", "scenario-walk", "test-gap-taxonomy"],
  // A new capability: consumer-facing surface, failure paths, and
  // algorithmic cost on the data it introduces (BOOP-469). The
  // performance lens replaces test-gap-taxonomy here; the test lens
  // stays in the catalog and reachable through the bug-fix and
  // test-only pools.
  "feature": ["api-surface", "unhandled-failures", "performance-lens"],
  // A non-functional restructuring: responsibilities, size and
  // branching, and the algorithmic cost the restructure can amplify
  // (BOOP-469). naming-clarity drops from the refactor default and
  // stays reachable through the docs and unknown pools.
  "refactor": ["mixed-responsibilities", "complexity-hotspots", "performance-lens"],
  // Prose changes: docs-vs-code accuracy first, then the light passes.
  // A pool holds exactly three entries — the pickExperts cap — and
  // classify.test.ts's pool-integrity test asserts the length, so
  // adding doc-accuracy drops clarity-patterns: it stays in the
  // catalog and reachable through other pools/complexity dispatch;
  // only the docs-type default pool changed.
  "docs": ["doc-accuracy", "naming-clarity", "magic-values"],
  // Tests-only: are the assertions real, are the gaps
  // categorised, do skips hide unverified paths.
  "test-only": ["assertion-intent", "test-gap-taxonomy", "conditional-test-absence"],
  // Build / CI / deploy / dependency changes: resilience of the
  // touched wiring, how testable the new wiring is, and the
  // algorithmic cost of what it runs (BOOP-469).
  // conditional-dispatch drops from the infra default (the most
  // code-shape-specific of the three) and stays classifier-reachable
  // from the full menu.
  "infra": ["recovery-resilience", "dependency-testability", "performance-lens"],
  // Conservative default when the type is unknown.
  "unknown": ["mixed-responsibilities", "silent-fallbacks", "naming-clarity"],
};

// The DB-resolved pools (BOOP_PR_TYPE_EXPERTS_JSON), when bound.
// Null = the static map applies. A module-level binding mirrors
// the registry's resolved-skill state: a fresh process handles
// exactly one Job, so this is per-run state.
let boundPools: Record<string, string[]> | null = null;

// configurePRTypeExperts binds BOOP_PR_TYPE_EXPERTS_JSON into the
// pools. Returns {prTypeCount} on success, null when raw is absent
// (the static fallback stays armed). A corrupt document is
// ignored — the run continues on the static map rather than
// failing.
export function configurePRTypeExperts(
  raw: string | null | undefined,
): { prTypeCount: number } | null {
  if (typeof raw !== "string" || raw.trim() === "") {
    boundPools = null;
    return null;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    boundPools = null;
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    boundPools = null;
    return null;
  }
  const out: Record<string, string[]> = {};
  for (const [prType, names] of Object.entries(doc as Record<string, unknown>)) {
    if (typeof prType !== "string" || prType.trim() === "") continue;
    if (!Array.isArray(names)) continue;
    const skills = names.filter(
      (n): n is string => typeof n === "string" && n.trim() !== "",
    );
    if (skills.length > 0) out[prType.trim()] = skills;
  }
  boundPools = out;
  return { prTypeCount: Object.keys(out).length };
}

// defaultRankedForType derives the skill priority list for a PR
// type: the bound DB pools when present, else the static map.
// Both fall back to the `unknown` pool so a type with no entry
// still dispatches something. Order = dispatch priority:
// pickExperts takes the top dispatchCeiling() entries.
export function defaultRankedForType(type: string): string[] {
  const pools = boundPools ?? PR_TYPE_DEFAULT_POOLS;
  const pool =
    pools[type] ??
    pools["unknown"] ??
    PR_TYPE_DEFAULT_POOLS["unknown"] ??
    [];
  return [...pool];
}
