# BOOP-309: runner — prompt caching via promptCacheKey

## Status

Landed in the OpenRouter + audit-hardening wave (`4ffe6ff`, squashed from `feature/local-run-improvements`). Exit-criterion verification: not recorded.


## Goal

Cut input-token cost for the repeated large prompts. The
narrator and experts resend ~30k chars of SKILL.md + lens text
per call; the OpenRouter Responses API accepts `promptCacheKey`
on the request, and OpenRouter sticky-routes a provider after a
cache hit to protect the cache.

## Background

From the 2026-09-09 SDK audit. Cache hits surface as
`usage.inputTokensDetails.cachedTokens` — already captured by
`usage.ts → telemetry.cacheReadTokens`, so the effect is
observable on the dashboard with no wire changes.

## Scope

1. `types.ts`: add `promptCacheKey?: string` to `CallDeps`. The
   workflow pins a per-run default (`boop-<jobName>`); per-stage
   keys are layered on top so the cache granularity matches the
   cache-stability of each stage's prefix.
2. `sdk.ts`: destructure `promptCacheKey` from `deps`; resolve
   from `deps.promptCacheKey`, then `BOOP_OPENROUTER_PROMPT_CACHE_KEY`
   env var (operator override); forward verbatim onto the
   `ResponsesRequest.promptCacheKey` field. An empty string is
   treated as absent — never sends `promptCacheKey: ""` on the
   wire.
3. `sdk.ts`: thread the resolved key into the request body.
4. `workflow.ts`: in the deps passed to the walkthrough, experts,
   narrator, ste-lint polisher, and classifier, set
   `promptCacheKey: \`boop-${ctx.jobName ?? "ad-hoc"}\`` so every
   stage in a Job shares the same cache prefix. Per-stage keys
   (e.g. `boop-<job>-narrator`) are layered on when the stage's
   prefix shape diverges enough to warrant a separate cache.
5. `config.ts`: thread `BOOP_OPENROUTER_PROMPT_CACHE_KEY` env var
   through `loadConfig` for operators who want a cluster-wide
   override (e.g. disable caching with `BOOP_OPENROUTER_PROMPT_CACHE_KEY=""`).
6. Tests: a fake `callModel` captures the request; assert the
   SDK forwards `promptCacheKey` unchanged; assert the env-fallback
   path applies when `deps.promptCacheKey` is absent; assert the
   empty-string path omits the field.

## Non-goals

- `sessionId` sticky routing (separate ticket once we measure
  cache effectiveness).
- Anthropic-style explicit `cache_control` block markers.
- Prompt ordering changes (the cache key is a passthrough; the
  ordering work that maximizes cache hits lives in a follow-up
  ticket — see `docs/retros/` after the first A/B measurement).

## Acceptance

- A/B run on the same PR shows `cached_tokens > 0` on second+
  calls sharing the prefix and a visible input-cost reduction in
  telemetry.
- Unit tests pin the contract: `deps.promptCacheKey` wins over
  the env; env wins over absent; empty string omits the field.

## Related

- 2026-09-09 OpenRouter SDK audit (optimization finding).
