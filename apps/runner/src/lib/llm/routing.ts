// OpenRouter routing preferences, in the wire shape OpenRouter expects.
//
// The runner's ProviderPreferences use camelCase (config.ts parses them
// from BOOP_OPENROUTER_PROVIDER_*). OpenRouter's provider object is
// snake_case. Keys with no rename pass through unchanged, so a
// preference added later still reaches the request.

import type { ProviderPreferences } from "../../types.ts";

// OpenRouter request options the runner sends: the provider object
// (routing preferences) and the model chain. Typed so a key cannot
// silently collide with the request options the bridge sets.
export type WireProviderPreferences = Record<string, unknown>;

export type OpenRouterRequest = {
  provider?: WireProviderPreferences;
  models?: string[];
};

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
): WireProviderPreferences | undefined {
  if (!prefs) return undefined;
  const out: WireProviderPreferences = {};
  for (const [key, value] of Object.entries(prefs)) {
    if (value === undefined) continue;
    out[WIRE_NAMES[key] ?? key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
