# BOOP-307: runner — SDK-native retries (delete manual 402/429/5xx loop)

## Status

Landed in the OpenRouter + audit-hardening wave (`4ffe6ff`, squashed from `feature/local-run-improvements`). Exit-criterion verification: not recorded. Follow-ups `00917bf`, `721e111`.


## Goal

Replace the hand-rolled retry loop in `callOpenRouter` with the
client SDK's built-in retry engine, which already supports custom
status codes, `Retry-After` handling, and backoff with jitter. The
SDK has no attempt-count cap (only elapsed time); we translate
`maxRetries` → `maxElapsedTime` on `RequestOptions.retries`.

## Background

From the 2026-09-09 SDK audit.

- Manual loop: `apps/runner/src/lib/openrouter/sdk.ts:294-339` plus
  the `isRetryableStatus` / `computeBackoffMs` / `sleep` helpers
  (sdk.ts:596-715, pre-BOOP-307). Retries 402/429/5xx, `maxRetries`
  3 (`DEFAULT_OPENROUTER_MAX_RETRIES`), Retry-After preference,
  exponential backoff ±25% jitter clamped [500ms, 120s].
- Client SDK `RequestOptions` (verified in the installed
  `@openrouter/sdk` 0.13.7 `esm/lib/sdks.d.ts:17,21`):
  `retries?: RetryConfig`, `retryCodes?: string[]`. The default
  `retryCodes` is `["5XX"]` — so today 5xx is retried **twice**
  (SDK internal + our loop) and 402/429 are never retried by the
  SDK on their own.
- The SDK retry engine natively honours `Retry-After` and
  `retry-after-ms` (verified in `esm/lib/retries.js`); backoff is
  `initialInterval * attempt^exponent + jitter`, capped at
  `maxInterval`. `PermanentError` stops the loop; `TemporaryError`
  returns the (exhausted) response.
- Hidden risk: the SDK default `maxElapsedTime` is **1 hour** —
  each of our manual "3 attempts" can internally retry 5xx far
  longer than intended (currently bounded only by the 25-min
  AbortController).

## Scope

1. sdk.ts: pass `RequestOptions` on the callModel dispatch with
   - `retryCodes: ["402", "429", "5XX"]`
   - `retries: { strategy: "backoff", backoff: { initialInterval:
     500, maxInterval: 60_000, exponent: 1.5, maxElapsedTime:
     <DEFAULT_OPENROUTER_RETRY_WINDOW_MS = 6 min> } }`
2. Delete the manual loop + `isRetryableStatus` + `computeBackoffMs`
   + `clamp` + `sleep` helpers.
3. Translate the existing retry env knobs: `maxRetries` (count)
   semantics → `openrouterRetryWindowMs` (elapsed-time bound). The
   knob is `BOOP_OPENROUTER_RETRY_WINDOW_MS` on the Job; setting it
   to 0 disables retries (`strategy: "none"`).
4. Port `openrouter.test.ts` retry coverage: the manual-loop tests
   asserted on call counts and `retry-after backoff` log lines;
   post-BOOP-307 the contract is the captured `RequestOptions`
   (`retryCodes`, `retries.backoff.*`, `signal`). The SDK's retry
   engine is itself SDK-tested; the runner tests the contract.
5. Port `config.test.ts`: `openrouterMaxRetries` and the
   backoff-bound fields are gone; replaced by `openrouterRetryWindowMs`.

## Non-goals

- Model-fallback retries at the dispatch layer (BOOP-305 covers
  classifier / expert fallbacks).
- No change to the 25-min wall-clock abort (`OPENCODE_TIMEOUT_MS`).

## Acceptance

- Unit test: a captured `RequestOptions` carries
  `retryCodes: ["402","429","5XX"]` and a bounded
  `retries.backoff` shape.
- No test asserts on the deleted helper internals.
- `bun run typecheck` clean; full suite green (modulo the
  pre-existing BOOP-310 maxOutputTokens belt-and-suspenders).

## Depends on

- none. Land before BOOP-305 rebase (both touch sdk.ts error paths).
