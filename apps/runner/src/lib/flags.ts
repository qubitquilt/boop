// Feature-flag accessor (BOOP-44 D1).
//
// The receiver resolves the tenant's feature_flags rows at
// submit time — enabled AND rollout_pct > the run's bucketed
// user hash — into a single BOOP_FEATURE_FLAGS_JSON env var
// on the Job (a `{"sample":true}`-shaped map; absent or
// empty when no flags apply). The runner reads the resolved
// set here and never talks to the store: flags affect
// runner behavior only, never receiver routing (the
// resolution happened before the Job spec was built).
//
// The accessor is env-as-arg like loadConfig: a pure
// function the pipeline calls once at ctx build and threads
// through, so tests can vary flag sets without touching
// process.env. A malformed value logs and resolves to an
// empty set (a broken flag stamp must never fail a review —
// the flag exists to gate optional behavior).

export type FeatureFlags = Readonly<Record<string, boolean>>;

export function parseFeatureFlags(raw: string | undefined | null): FeatureFlags {
  if (raw == null || raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      // Non-boolean entries are dropped, not coerced — a
      // stamp written by anything other than the receiver's
      // resolution is treated as absent.
      if (typeof value === "boolean") out[key] = value;
    }
    return out;
  } catch {
    // Malformed JSON: the receiver's stamp is the only
    // writer, so this is a deployment bug — log-worthy for
    // the caller, but a review must not fail over a flag.
    return {};
  }
}

/** `flags["sample"]`-style read that treats absent as false. */
export function isEnabled(flags: FeatureFlags, key: string): boolean {
  return flags[key] === true;
}

/**
 * BOOP-108 / BOOP-109 / BOOP-111: the flag keys this runner
 * consumes, as constants.
 *
 * These are a cross-app contract. The receiver resolves the
 * tenant's `feature_flags` rows into `BOOP_FEATURE_FLAGS_JSON` at
 * Job-submit time; an admin types the key into the settings UI;
 * this runner compares it here. Nothing in that path shares a type
 * — the wire is a JSON blob written by one service and read by
 * another — so the agreement is currently four bare string
 * literals and a ticket file.
 *
 * A typo in the admin UI, or drift among the literals, silently
 * resolves the features to off: no error, no log, and every test
 * still passes because the tests hand-feed the same literals they
 * assert on. Exporting the keys makes the set enumerable, so
 * `flags.test.ts` can assert the runner's spellings against one
 * list instead of against prose.
 *
 * These are NOT a registry the receiver validates against — the
 * receiver cannot import this file. The list is here so the
 * runner's own side is pinned, and so a new flag is added in one
 * obvious place.
 */
// The structural index (Tokenade, formerly CodeGraph). The key stays
// `code_graph`: tenant overrides are stored under it, and renaming it
// would silently turn those overrides off.
export const FLAG_CODE_GRAPH = "code_graph";
export const FLAG_CODE_HISTORY = "code_history";
// BOOP-157: the auto-fix wave's gate. Flag on → the `fix` macro
// stage runs after the review posts (selection, bounds, agent loop,
// commit + push all live behind it). Flag off → the stage logs one
// skip line and the pipeline is byte-identical to pre-wave runs.
export const FLAG_AUTO_FIX = "auto_fix";
// BOOP-299: the repo-level learnings document. Flag on → the
// `learnings` sub-stage seeds the repository's rolling markdown
// document and hands every expert its heading TOC, and the
// `reflection` sub-stage curates the document at the end of the
// run. Flag off → both log one skip line and the pipeline is
// byte-identical to pre-BOOP-299 runs.
export const FLAG_LEARNINGS = "learnings";
// BOOP-324: mined rules from applied fixes. Flag on → the
// `mined-rules` sub-stage loads approved rules as lenses, and the
// `mined-rules-miner` end-of-run stage proposes candidates.
export const FLAG_MINED_RULES = "mined_rules";
// BOOP-325: relevance provenance (team accepted/rejected before).
// Flag on → the `relevance-provenance` sub-stage reads provenance,
// and the `record-provenance` end-of-run stage writes it.
export const FLAG_RELEVANCE_PROVENANCE = "relevance_provenance";
// BOOP-326: risk areas (bug locations). Flag on → the `risk-areas`
// sub-stage loads overlapping risk areas as a lens, and the
// `record-risk-areas` end-of-run stage writes them.
export const FLAG_RISK_AREAS = "risk_areas";
// BOOP-300: large-PR chunking. Flag on → a change set that does
// not fit one review pass is split into chunks, each chunk is
// reviewed on its own, and the results are merged conservatively.
// Flag off → the dispatch reviews the whole change set in one
// pass, as it always has.
export const FLAG_CHUNKING = "chunking";
// BOOP-309: diff-size model routing. Flag on → the runner picks the
// run's model from the size of the diff, using the bands the
// deployment configured. Flag off → the run keeps the model it was
// configured with.
export const FLAG_DIFF_SIZE_ROUTING = "diff_size_routing";
// BOOP-329: review-depth tiers. Flag on → the runner picks the
// depth tier (base | plus | apex) from the size and risk of the
// change set, caps it at the depth the tenant's plan buys, and
// reviews the run at that depth. Flag off → the run carries no
// tier and the panel is unchanged.
export const FLAG_REVIEW_DEPTH = "review_depth";
// BOOP-305: the per-language rule layer. Flag on → the rules
// sub-stage reads the rule catalog from the ConfigMap mount and
// every expert merges the matching language checklists over the
// skill contract. Flag off → the sub-stage logs one skip line and
// the expert prompt is byte-identical to pre-BOOP-305 runs.
//
// The wire key is `language_rules`, deliberately not `rules`:
// `mined_rules` gates a different mechanism one prefix away, and a
// key that close resolves a mistype silently to off — no error, no
// log. A distinct key cannot collide with a neighbor.
export const FLAG_LANGUAGE_RULES = "language_rules";
// BOOP-320: the verification receipts. Flag on → the expert output
// spec asks for a verification script, the runner executes the script
// under the tool guard, and the finding carries the receipt. A finding
// whose verification did not confirm is not trusted as Blocking.
// Flag off → the spec is unchanged, no script runs, and the expert
// prompt is byte-identical to a pre-BOOP-320 run.
export const FLAG_VERIFICATION = "verification";
// BOOP-319: the obligations pass. Flag on → the runner enumerates
// the change's cross-location reliance triples and checks each one
// with a verifier that reads both ends; a violated obligation
// becomes a finding. Flag off → the sub-stage logs one skip line
// and the pipeline is byte-identical to pre-BOOP-319 runs.
export const FLAG_OBLIGATIONS = "obligations";
// #1364: stacked-PR plan prompt injection. Flag on → when
// BOOP_STACK_PLAN_JSON is resolved, the runner renders the rung chain
// and bottom PR intent inside the prompt's shared untrusted marker
// pair (and surfaces unresolved status + reason in the review's DATA
// section). Flag off → prompts are byte-identical to today's.
export const FLAG_STACK_PLAN = "stack_plan";
// #1363: stacked-PR seam pass. Flag on → when BOOP_STACK_PLAN_JSON is
// resolved, the scope sub-stage computes regions written by ancestor
// PRs and rewritten by this PR in fork-point coordinates, and injects
// the bounded seam list (or coordinate-skew / unavailable notice) into
// every expert prompt and the narrator. Flag off → prompts are
// byte-identical to today's.
export const FLAG_STACK_SEAMS = "stack_seams";

/** Every key the runner reads. Add new flags here. */
export const RUNNER_FEATURE_FLAG_KEYS: readonly string[] = [
  FLAG_CODE_GRAPH,
  FLAG_CODE_HISTORY,
  FLAG_AUTO_FIX,
  FLAG_LEARNINGS,
  FLAG_MINED_RULES,
  FLAG_RELEVANCE_PROVENANCE,
  FLAG_RISK_AREAS,
  FLAG_CHUNKING,
  FLAG_DIFF_SIZE_ROUTING,
  FLAG_REVIEW_DEPTH,
  FLAG_LANGUAGE_RULES,
  FLAG_VERIFICATION,
  FLAG_OBLIGATIONS,
  FLAG_STACK_PLAN,
  FLAG_STACK_SEAMS,
];
