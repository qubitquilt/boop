# BOOP-308: runner — SDK-native call simplifications in sdk.ts

## Goal

Adopt three SDK-native mechanisms that replace hand-rolled
equivalents in `callOpenRouter`. No behavior change beyond what the
SDK already provides.

## Scope

1. `strictFinalResponse: true` on the callModel request replaces
   the manual empty-text throw (sdk.ts:353-355). The SDK throws on
   an empty final `output` even after tool rounds; without the
   flag it retries once internally then accepts empty text. Keep a
   thin error wrap so the log shape
   ("OpenRouter completion failed ...") stays.
2. `AbortSignal.timeout(timeoutMs)` replaces the manual
   controller + `setTimeout` + `clearTimeout` dance
   (sdk.ts:163-166 and the `finally` at 391-393). Same semantics,
   less code; Node 22 supports it.
3. Drop the `as unknown as` cast for `getReasoningStream`
   (sdk.ts:309-315) — the installed 0.9.0 `.d.ts` declares it
   (`esm/lib/model-result.d.ts:1160`); the "the .d.ts lags"
   comment is stale. Remove both.

## Non-goals

- No retry changes (BOOP-307), no telemetry changes (BOOP-306).

## Acceptance

- `bun run typecheck` clean with the cast removed (proves the type
  exists).
- `bun test src/lib/openrouter.test.ts` green.

## Depends on

- none; prefer landing after BOOP-307 to avoid rebasing sdk.ts
  twice.
