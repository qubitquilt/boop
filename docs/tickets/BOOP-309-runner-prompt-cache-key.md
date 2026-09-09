# BOOP-309: runner — prompt caching via promptCacheKey

## Goal

Cut input-token cost for the repeated large prompts. The narrator
and experts resend ~30k chars of SKILL.md + lens text per call; the
OpenRouter Responses API accepts `promptCacheKey` on the request,
and OpenRouter sticky-routes a provider after a cache hit to
protect the cache.

## Background

- Docs: openrouter.ai/docs/guides/best-practices/prompt-caching.
- Cache hits surface as `usage.inputTokensDetails.cachedTokens` —
  already mapped by `usage.ts` into `telemetry.cacheReadTokens`,
  so the effect is observable on the dashboard with zero wire
  changes.
- `promptCacheKey` is a passthrough field on `ResponsesRequest`
  (verified in the installed SDK types).

## Scope

1. Thread a per-run cache key (e.g. `boop-<runId>`) through
   `CallDeps` into the callModel request as `promptCacheKey`.
2. Check prompt construction order in `prompt.ts`: the shared,
   stable prefix (skill + instructions) must come **before** the
   per-lens divergence or cache hits stay ~0. Reorder if needed.
3. Measure: cost + `cached_tokens` before/after on a review-all
   batch against the same PRs. Keep the feature behind a config
   flag so it can be disabled per environment.

## Non-goals

- `sessionId` sticky routing (only if measurement shows the cache
  key alone is insufficient).
- Anthropic-style explicit `cache_control` block markers.

## Acceptance

- A/B run on the same PR shows `cached_tokens > 0` on second+ calls
  sharing the prefix and a visible input-cost reduction in
  telemetry.

## Related

- 2026-09-09 OpenRouter SDK audit (optimization finding).
