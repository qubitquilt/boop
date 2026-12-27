// The lens telemetry rules, in one place.
//
// A row marked `failed` records a failed attempt's spend: the
// session ran, spent, and died before it returned an answer. The
// cost is real, so the cost tables include the row; the lens
// contributed nothing to the review.
//
// Both rules below used to live as inline predicates, restated at
// every site that needed them. One site — the degraded summary note
// — was missed. They live here so the next site reads the rule
// instead of restating it.

import type { LensTelemetry } from "../types.ts";

/**
 * lensContributed reports that a telemetry row records a lens that
 * contributed to the review. A failed attempt's spend row does not:
 * the session died before it returned an answer.
 *
 * The failed lens is named to the author elsewhere (the
 * failed-expert coverage gap, the checklist's failed count), so
 * dropping it from a list of the lenses that ran loses nothing.
 */
export function lensContributed<T extends { failed?: unknown }>(
  row: T | null | undefined,
): row is T {
  return row != null && row.failed !== true;
}

/**
 * telemetryFromCallResult builds a LensTelemetry row from a model
 * call result, returning null when no call result was returned.
 * Shared by custom-lens, default-expert, and packet-expert builders
 * so CallResult-derived fields (including `partial`) stay in one place.
 */
export function telemetryFromCallResult(
  lens: string,
  callResult: {
    model?: string;
    usage?: Record<string, unknown>;
    stepCount?: number;
    forcedFinalTurn?: boolean;
  } | null | undefined,
  fallbackModel?: string | null,
): LensTelemetry | null {
  if (!callResult) return null;
  const u = callResult.usage || {};
  return {
    lens,
    model: callResult.model || fallbackModel || "",
    provider: "openrouter",
    inputTokens: (u["prompt_tokens"] as number) ?? 0,
    outputTokens: (u["completion_tokens"] as number) ?? 0,
    reasoningTokens: (u["reasoning_tokens"] as number) ?? 0,
    cacheReadTokens: (u["cached_tokens"] as number) ?? 0,
    cacheWriteTokens: 0,
    costUsd: (u["cost"] as number) ?? 0,
    stepCount:
      typeof callResult.stepCount === "number" && callResult.stepCount > 0
        ? callResult.stepCount
        : 1,
    ...(callResult.forcedFinalTurn === true ? { partial: true } : {}),
  };
}

/**
 * sumTelemetryInto folds one lens telemetry row into another.
 *
 * The receiver's lens_telemetry table is UNIQUE(run_id, lens,
 * stage), so two rows for one lens at one stage cannot both be
 * posted: their usage is summed into one row. The failed mark is an
 * AND — a lens that failed one attempt and ran another contributed,
 * so the merged row stays marked failed only when every row folded
 * into it is a failed attempt.
 *
 * The fold key stays with the caller: both folds key by lens alone
 * (a dispatch snapshot's rows all belong to the dispatch stage, and
 * pre-BOOP-372 rows carry no stage at all), but a caller that keys
 * by lens and stage must be able to.
 */
export function sumTelemetryInto(
  existing: LensTelemetry,
  row: LensTelemetry,
): LensTelemetry {
  existing.inputTokens += row.inputTokens || 0;
  existing.outputTokens += row.outputTokens || 0;
  existing.reasoningTokens += row.reasoningTokens || 0;
  existing.cacheReadTokens += row.cacheReadTokens || 0;
  existing.cacheWriteTokens += row.cacheWriteTokens || 0;
  existing.costUsd += row.costUsd || 0;
  existing.stepCount += row.stepCount || 0;
  existing.failed = existing.failed === true && row.failed === true;
  // The partial mark is an OR, unlike failed's AND: a lens whose
  // salvaged (forced-final-turn) attempt is folded in contributed
  // partial coverage even if another row is a normal attempt, and
  // the merged row must keep saying so.
  if (row.partial === true) existing.partial = true;
  return existing;
}
