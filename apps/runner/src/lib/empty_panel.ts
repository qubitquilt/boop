// Why an empty or narrowed expert panel recorded a failure. The cause
// rides on the synthetic failed-expert error, so the narrate placeholder
// can pick a narrative that fits it: a mechanical gate skip is not an
// expert failure, and its advice must not send the author to re-trigger the
// review or pin a different model, because neither clears the gate.
export type EmptyPanelCause =
  | "mechanical-gate"
  | "mechanical-gate-partial"
  | "empty-panel";

export class EmptyPanelError extends Error {
  override readonly cause: EmptyPanelCause;

  constructor(message: string, cause: EmptyPanelCause = "empty-panel") {
    super(message);
    this.name = "EmptyPanelError";
    this.cause = cause;
  }
}

/** The synthetic name for a deliberate panel narrowing, not a failed lens. */
export const PARTIAL_GATE_EXPERT_NAME =
  "(non-security lenses skipped by mechanical gate)";

/**
 * PartialGateError records a partial coverage gap from the BOOP-94
 * mechanical gate: BOOP-1671 keeps the security-capable lenses on a
 * security-relevant diff, so the dispatched lenses DID run. The reason
 * still reaches the narrate placeholder and the final summary so a run
 * with a suppressed panel never presents itself as a full approval, while
 * the run index counts the lenses that ran as completed.
 */
export class PartialGateError extends EmptyPanelError {
  constructor(message: string) {
    super(message, "mechanical-gate-partial");
    this.name = "PartialGateError";
  }
}

/**
 * isPartialGateMarker reports whether a failed-expert entry is the
 * synthetic reason for a mechanically narrowed panel, not a failed lens.
 */
export function isPartialGateMarker(f: {
  name?: unknown;
  err?: unknown;
} | null | undefined): boolean {
  return Boolean(
    f &&
      (f.name === PARTIAL_GATE_EXPERT_NAME ||
        (f.err instanceof EmptyPanelError &&
          f.err.cause === "mechanical-gate-partial")),
  );
}

/** realFailedExperts drops synthetic partial-gate markers from a failure list. */
export function realFailedExperts(
  failed: ReadonlyArray<{ name: string; err: unknown }> | undefined,
): Array<{ name: string; err: unknown }> {
  return (failed ?? []).filter((f) => !isPartialGateMarker(f));
}
