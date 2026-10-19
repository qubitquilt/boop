// BOOP-309: diff-size model routing.
//
// A review that reads a 40-file diff does not need the same model as
// a review that reads three lines. The runner has one configured
// model today (`ctx.openrouterModel`), so every review pays the
// same price regardless of the change set it is about.
//
// This module decides which model a run uses, from the size of the
// diff — the size the provider reports (file count, hunk count,
// changed lines), never a tokenizer. The rules are bands: each band
// caps the size it serves and names the model that serves it.
//
// The module is pure. It reads no git, calls no model, and decides
// nothing about quality — only which band a size falls into. The
// caller supplies the size it measured and applies the result.
//
// The bands are deployment configuration, not code: which model
// serves a small PR is a cost decision the deployment makes, and the
// runner is not the place where the model catalogue lives. See
// `routingBandsFromEnv` in `agents_config.ts`.

import type { LensTelemetry } from "../types.ts";

/** The provider-reported size of a change set. */
export type DiffSize = {
  /** Changed files in the diff. */
  files: number;
  /** Hunks in the diff — the regions git reports as separate edits. */
  hunks: number;
  /** Added + deleted lines. */
  changedLines: number;
};

/**
 * One size band. A diff the band serves is at most every one of the
 * band's limits.
 */
export type RoutingBand = {
  /**
   * The band's name, carried into the decision and the log line.
   * It is a *band*, not a tier: the runner already uses "tier" for
   * the tenant's plan and for the skill tiers, and a third meaning
   * is a trap for the next reader.
   */
  name: string;
  /** Most changed files this band serves. */
  maxFiles: number;
  /** Most hunks this band serves. */
  maxHunks: number;
  /** Most changed lines this band serves. */
  maxChangedLines: number;
  /** The model this band routes to. */
  model: string;
};

/** The band a size fell into, and why. */
export type RoutingDecision = {
  /** The model the run should use. */
  model: string;
  /** The band's name. */
  band: string;
  /** A one-line explanation, for the log and the lens row. */
  reason: string;
  /** The band that matched. */
  rule: RoutingBand;
};

function nonNegative(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return null;
  return Math.floor(value);
}

/**
 * The band table, and what was dropped from it.
 */
export type RoutingTable = {
  /** The usable bands, smallest first. */
  bands: RoutingBand[];
  /**
   * The bands that were dropped, with the reason. A dropped band
   * is not a detail: the survivor becomes the ceiling for every
   * oversized diff, so an operator whose top band was dropped
   * would otherwise read a normal-looking ceiling message and
   * assume the cap they wrote is in effect.
   */
  dropped: Array<{ index: number; reason: string }>;
};

/**
 * parseRoutingBands reads the band table from its JSON form.
 *
 * Returns null when there is nothing to route with: an absent,
 * empty, or malformed value, or a table whose every band is
 * unusable. A broken table must not fail a review — the run keeps
 * the model it was configured with.
 */
export function parseRoutingBands(raw: string | undefined | null): RoutingTable | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const bands: RoutingBand[] = [];
  const dropped: RoutingTable["dropped"] = [];
  for (const [index, entry] of parsed.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      dropped.push({ index, reason: "not a band object" });
      continue;
    }
    const row = entry as Record<string, unknown>;
    const model = typeof row.model === "string" ? row.model.trim() : "";
    if (!model) {
      dropped.push({ index, reason: "no model" });
      continue;
    }
    const maxFiles = nonNegative(row.max_files);
    const maxHunks = nonNegative(row.max_hunks);
    const maxChangedLines = nonNegative(row.max_changed_lines);
    // A band with an unusable limit is dropped, not repaired: a
    // limit of "unlimited" is what an absent limit means, and
    // guessing a number would route on a fiction.
    if (maxFiles === null || maxHunks === null || maxChangedLines === null) {
      dropped.push({ index, reason: "an unusable limit" });
      continue;
    }
    const name =
      typeof row.band === "string" && row.band.trim() !== ""
        ? row.band.trim()
        : typeof row.tier === "string" && row.tier.trim() !== ""
          ? row.tier.trim()
          : model;
    bands.push({ name, maxFiles, maxHunks, maxChangedLines, model });
  }
  if (bands.length === 0) return null;
  return { bands, dropped };
}

/**
 * routeByDiffSize picks the band that serves a diff.
 *
 * The bands are ordered from the smallest to the largest, and the
 * first band the diff fits under wins: a small diff lands in the
 * small band, a bigger one in the next band up. A diff larger than
 * every band lands in the largest band — that band is the ceiling,
 * and the diff is served by the strongest model the table offers.
 *
 * Returns null when there is no table to route with.
 */
export function routeByDiffSize(
  size: DiffSize,
  bands: readonly RoutingBand[] | null | undefined,
): RoutingDecision | null {
  if (!Array.isArray(bands) || bands.length === 0) return null;
  const measured: DiffSize = {
    files: nonNegative(size?.files) ?? 0,
    hunks: nonNegative(size?.hunks) ?? 0,
    changedLines: nonNegative(size?.changedLines) ?? 0,
  };
  for (const band of bands) {
    if (
      measured.files <= band.maxFiles &&
      measured.hunks <= band.maxHunks &&
      measured.changedLines <= band.maxChangedLines
    ) {
      return {
        model: band.model,
        band: band.name,
        reason:
          `${measured.files} files, ${measured.hunks} hunks, ${measured.changedLines} changed lines` +
          ` fit the ${band.name} band`,
        rule: band,
      };
    }
  }
  const ceiling = bands[bands.length - 1]!;
  return {
    model: ceiling.model,
    band: ceiling.name,
    reason:
      `${measured.files} files, ${measured.hunks} hunks, ${measured.changedLines} changed lines` +
      ` exceed every band; the ${ceiling.name} band is the ceiling`,
    rule: ceiling,
  };
}

/**
 * The lens row for a routing decision.
 *
 * The row rides the `decisions:` channel — the same channel the
 * Decisions API rows use — because a routing decision is not a lens
 * that ran: it cost nothing and it reviewed nothing. The prefix is
 * what the dashboard and the tenant summary read to keep those rows
 * out of the "lenses that ran" list.
 */
export function routingLensRow(decision: RoutingDecision): LensTelemetry {
  return {
    lens: "decisions:model_routing",
    model: decision.model,
    provider: "openrouter",
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    stepCount: 0,
  };
}
