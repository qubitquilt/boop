// OpenRouter routing preferences, in the wire shape OpenRouter expects.
//
// The runner's ProviderPreferences use camelCase (config.ts parses them
// from BOOP_OPENROUTER_PROVIDER_*). OpenRouter's provider object is
// snake_case. Keys with no rename pass through unchanged, so a
// preference added later still reaches the request.

import type { ProviderPreferences } from "../../types.ts";

const WIRE_NAMES: Record<string, string> = {
  allowFallbacks: "allow_fallbacks",
  requireParameters: "require_parameters",
  dataCollection: "data_collection",
  preferredMinThroughput: "preferred_min_throughput",
  preferredMaxLatency: "preferred_max_latency",
  maxPrice: "max_price",
};

export function toOpenRouterRouting(
  prefs: ProviderPreferences | null | undefined,
): Record<string, unknown> | undefined {
  if (!prefs) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(prefs)) {
    if (value === undefined) continue;
    out[WIRE_NAMES[key] ?? key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
