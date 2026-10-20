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
// It also owns the routing row's shape — the `decisions:` channel
// name, and the model and provider the row records — because the
// row is part of the same decision. The provider comes from the
// model id (`openrouter/vendor/model` → "openrouter"), which is
// what the row builder in `openrouter/telemetry.ts` records for
// the rows beside it.
//
// The bands are deployment configuration, not code: which model
// serves a small PR is a cost decision the deployment makes, and the
// runner is not the place where the model catalogue lives. See
// `routingBandsFromEnv` in `agents_config.ts`.

import type { LensTelemetry } from "../types.ts";
import { stripOpenRouterPrefix } from "./openrouter/telemetry.ts";

/** The provider-reported size of a change set. */
export type DiffSize = {
  /** Changed files in the diff. */
  files: number | null | undefined;
  /** Hunks in the diff — the regions git reports as separate edits. */
  hunks: number | null | undefined;
  /** Added + deleted lines. */
  changedLines: number | null | undefined;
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
   * Why the table itself could not be read. Set when the value is
   * not a table at all, so the caller can say "the table is
   * malformed" instead of routing nothing in silence.
   */
  error?: string;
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
 * Returns null when there is nothing to route with: an absent or
 * empty value — no table is configured, and there is nothing to
 * report. A value that is there but unusable comes back with no
 * bands and the reason, so the caller can say so: a table written
 * with `maxFiles` instead of `max_files`, or one that is not JSON
 * at all, must not look like "routing is off". A broken table must
 * not fail a review: the run keeps the model it was configured
 * with.
 */
export function parseRoutingBands(raw: string | undefined | null): RoutingTable | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { bands: [], dropped: [], error: "the table is not valid JSON" };
  }
  if (!Array.isArray(parsed)) {
    return { bands: [], dropped: [], error: "the table is not an array of bands" };
  }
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
    // A band with no name is named after its model: the name is a
    // label, and the model id is the one label the band always has.
    const name = typeof row.band === "string" && row.band.trim() !== "" ? row.band.trim() : model;
    bands.push({ name, maxFiles, maxHunks, maxChangedLines, model });
  }
  if (bands.length === 0) {
    // Every band was unusable. The table is still returned, with
    // the reasons: a table written with `maxFiles` instead of
    // `max_files` drops every band, and the operator has to see
    // why — a bare null says nothing, and "routing is off" and
    // "your table is wrong" look the same from the run.
    return { bands, dropped };
  }
  // The bands are sorted smallest-first, so the table's order in
  // the JSON does not decide which model serves which diff. An
  // operator who writes the table largest-first would otherwise
  // send a one-file diff to the strongest model.
  bands.sort((a, b) => bandSize(a) - bandSize(b));
  return { bands, dropped };
}

/**
 * bandSize is the band's position on the ladder: the largest
 * limit it serves. The bands are ordered by it, so the smallest
 * band (the one a tiny diff lands in) comes first.
 */
function bandSize(band: RoutingBand): number {
  return Math.max(band.maxFiles, band.maxHunks, band.maxChangedLines);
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
  // The bands are sorted here, not only in the parser: the
  // function's result (the first match, the last as the ceiling)
  // depends on the order, and nothing in the signature says the
  // caller sorted it. Sorting again is idempotent and cheap.
  const ordered = [...bands].sort((a, b) => bandSize(a) - bandSize(b));
  // A size nobody measured is not a size of zero. Zero satisfies
  // every band's limits, so an unmeasured diff would land in the
  // cheapest band — the opposite of what a failure should do. The
  // guard lives here so every caller gets it.
  const files = nonNegative(size?.files);
  const hunks = nonNegative(size?.hunks);
  const changedLines = nonNegative(size?.changedLines);
  if (files === null || hunks === null || changedLines === null) return null;
  const measured = { files, hunks, changedLines };
  for (const band of ordered) {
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
      };
    }
  }
  const ceiling = ordered[ordered.length - 1]!;
  return {
    model: ceiling.model,
    band: ceiling.name,
    reason:
      `${measured.files} files, ${measured.hunks} hunks, ${measured.changedLines} changed lines` +
      ` exceed every band; the ${ceiling.name} band is the ceiling`,
  };
}

/**
 * RoutingRecord is the routing decision as the run carries it: the
 * decision plus the size it was made from. The run's state holds
 * this type, so there is one definition of the shape.
 */
export type RoutingRecord = RoutingDecision & {
  files: number;
  hunks: number;
  changedLines: number;
};

/**
 * providerOf is the provider a model id names. OpenRouter model
 * ids carry the "openrouter/" prefix, and the other lens rows
 * record the model without it — so the row beside them reads the
 * same. A model id with no OpenRouter prefix names its provider
 * in its first segment ("vendor/cheap-model" → "vendor").
 */
function providerOf(model: string): string {
  const trimmed = (model || "").trim();
  if (trimmed.startsWith("openrouter/")) return "openrouter";
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return "";
  return trimmed.slice(0, slash);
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
    // The other lens rows record the model without the OpenRouter
    // prefix (stripOpenRouterPrefix), so a row here spelled
    // "openrouter/vendor/cheap-model" would not sit beside them
    // in the same table. The provider is named separately, and a
    // band naming a direct-provider model is labelled with it.
    model: stripOpenRouterPrefix(decision.model),
    provider: providerOf(decision.model),
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    stepCount: 0,
  };
}
