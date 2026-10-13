# BOOP-310: runner — OpenRouter module hygiene (dead code + stale comments)

## Status

Landed in the OpenRouter + audit-hardening wave (`4ffe6ff`, squashed from `feature/local-run-improvements`). Exit-criterion verification: not recorded.


## Goal

Small dead-code and comment-drift fixes in the OpenRouter modules.
No behavior change.

## Scope

1. `tokens.ts`: `ENCODER_CACHE` is write-never — `resolveEncoder`
   (lines 60-88) reads the cache but nothing ever calls `.set()`.
   The memoization described in the header comment does not exist
   and `isExactMatch` is always false. Since every model resolves
   to o200k_base today, delete the cache, the
   `encodeCounterForTest` seam, and the `void defaultEncoder`
   hack — or, if the model→encoding map is genuinely planned,
   implement it properly with a test.
2. `sdk.ts:244-247`: comment says "each attempt gets its own
   AbortController" — the code creates one controller/timer for
   the whole retry loop (sdk.ts:163-166). Fix the comment (the
   whole-loop budget is the intended behavior; if BOOP-307 landed,
   the loop is gone anyway).
3. `sdk.ts:203`: stale "sending both `maxOutputTokens` + `max_tokens`"
   comment — the code sends camelCase only (correct).
4. `sdk.ts:121-123`: header-name comment says `X-Title` /
   `X-App-Categories`; the SDK actually sends
   `X-OpenRouter-Title` / `X-OpenRouter-Categories` (X-Title is
   legacy). Fix the comment.

## Acceptance

- `bun run typecheck` + full test suite green; no behavioral diff.
