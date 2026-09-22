// Feature-flag accessor (BOOP-287 D1).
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
