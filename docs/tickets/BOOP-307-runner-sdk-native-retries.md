# BOOP-307: runner — SDK-native retries (delete manual 402/429/5xx loop)

## Goal

Replace the hand-rolled retry loop in `callOpenRouter` with the
client SDK's built-in retry engine, which already supports custom
status codes, `Retry-After` handling, and backoff with jitter.

## Background

- Manual loop: `apps/runner/src/lib/openrouter/sdk.ts:238-300` plus
  the `isRetryableStatus` / `computeBackoffMs` / `sleep` helpers
  (sdk.ts:486-616). Retries 402/429/5xx, `maxRetries` 3
  (`DEFAULT_OPENROUTER_MAX_RETRIES`), Retry-After preference,
  exponential backoff ±25% jitter clamped [500ms, 120s].
- Client SDK `RequestOptions` (verified in the installed
  @openrouter/sdk 0.13.7 `esm/lib/sdks.d.ts:17,21`):
  `retries?: RetryConfig`, `retryCodes?: string[]`. The default
  `retryCodes` is `["5XX"]` — so today 5xx is retried **twice**
  (SDK internal + our loop) and 402/429 are never retried by the
  SDK.
- The SDK retry engine natively honours `Retry-After` and
  `retry-after-ms` (verified in `esm/lib/retries.js`); backoff is
  `initialInterval * attempt^exponent + jitter`, capped at
  `maxInterval`. `PermanentError` stops the loop.
- Hidden risk: the SDK default `maxElapsedTime` is **1 hour** —
  each of our manual "3 attempts" can internally retry 5xx far
  longer than intended (currently bounded only by the 25-min
  AbortController).

## Scope

1. Pass `RequestOptions` on the callModel dispatch:
   `retryCodes: ["402", "429", "5XX"]` and a bounded
   `retries: { strategy: "backoff", backoff: { initialInterval: 500,
   maxInterval: 120_000, exponent: 2, maxElapsedTime: <config,
   ~6 min> } }`.
2. Delete the manual loop + `isRetryableStatus` +
   `computeBackoffMs` (and `sleep` if nothing else uses it). Keep
   `wrapSdkError`.
3. Map the existing retry env knobs: the attempt-count semantics
   (`DEFAULT_OPENROUTER_MAX_RETRIES`) have no direct SDK
   equivalent — translate to `maxElapsedTime` and document the
   change in config.ts.
4. Port `openrouter.test.ts` retry coverage: fake `callModel`
   rejecting with status errors; assert the captured
   `RequestOptions` carry `retryCodes` / `retries` and that
   exhaustion still surfaces via `wrapSdkError`.
5. The agent engine composes run-signal + caller signal per
   dispatch — passing our AbortController signal stays correct.

## Non-goals

- Model-fallback retries at the dispatch layer (BOOP-305 covers
  classifier / expert fallbacks).
- No change to the 25-min wall-clock abort.

## Acceptance

- Unit test: a `callModel` fake rejecting 402 twice then
  succeeding — with SDK retries disabled for the test — the
  captured RequestOptions include `retryCodes:
  ["402","429","5XX"]`.
- No test asserts on the deleted helper internals.

## Depends on

- none. Land before BOOP-305 rebase (both touch sdk.ts error paths).

## Related

- 2026-09-09 OpenRouter SDK audit.
