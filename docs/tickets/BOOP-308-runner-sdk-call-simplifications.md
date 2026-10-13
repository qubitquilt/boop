# BOOP-308: runner — SDK-native call simplifications in sdk.ts

## Status

Landed in the OpenRouter + audit-hardening wave (`4ffe6ff`, squashed from `feature/local-run-improvements`). Exit-criterion verification: not recorded.


## Goal

Adopt three SDK-native mechanisms that replace hand-rolled
equivalents in `callOpenRouter`. No behavior change beyond what the
SDK already provides.

## Background

From the 2026-09-09 SDK audit. Three small surgery sites:

1. **`strictFinalResponse: true`** (sdk.ts:420-422, pre-BOOP-308) —
   the runner manually throws on empty `output` after `getText()`.
   The SDK has `strictFinalResponse: true` which is the documented
   way to reject empty `output` even after tool rounds; without
   the flag the SDK retries once internally and accepts empty
   text. The runner-thrown error shape (a plain `Error`) is now
   caught by the getText/getResponse catch above and re-thrown via
   `wrapSdkError`, so the standard "OpenRouter completion failed
   (<status>): <msg>" contract is preserved.

2. **`AbortSignal.timeout(timeoutMs)`** (sdk.ts:191-194,
   pre-BOOP-308) — the runner constructs an `AbortController` +
   `setTimeout` + `clearTimeout` trio. `AbortSignal.timeout` is
   the Node 22+ idiomatic equivalent: same semantics (signal
   aborts after `timeoutMs`), the timer is unref'd so it does not
   keep the event loop alive, and no `finally` is needed. The
   `AbortControllerCtor?: typeof AbortController` seam on
   `CallDeps` is removed (no caller passed it).

3. **`getReasoningStream()` cast** (sdk.ts:370-372, pre-BOOP-308)
   — the runner cast through `as unknown as` because the comment
   claimed the SDK `.d.ts` lagged the runtime. The installed 0.9.0
   type does declare `getReasoningStream()` (verified at
   `node_modules/@openrouter/agent/esm/lib/model-result.d.ts:1160`).
   The local `ModelResult` type now carries the getter so the
   cast is unnecessary.

## Scope

1. sdk.ts: pass `strictFinalResponse: true` on the callModel
   request. Delete the post-`getText` empty-text throw.
2. sdk.ts: replace the controller + timer + cleanup with
   `AbortSignal.timeout(timeoutMs)`.
3. sdk.ts: drop the `result as unknown as` cast for
   `getReasoningStream`. Rename the local array to
   `reasoningChunks` to avoid shadowing the request-side
   `reasoning` control destructured from `deps`.
4. types.ts: add `getReasoningStream?` to the local `ModelResult`.
5. types.ts: drop the `AbortControllerCtor?` seam from `CallDeps`.
6. openrouter.test.ts: replace the stale "throws when the
   response has no assistant text" test with three pinning
   tests — `strictFinalResponse: true` on the wire,
   `AbortSignal.timeout` aborts correctly, `AbortControllerCtor`
   seam is gone.

## Non-goals

- No retry changes (BOOP-307), no telemetry changes (BOOP-306),
  no routing changes (BOOP-312).

## Acceptance

- `bun run typecheck` clean; full suite green (modulo the
  pre-existing BOOP-310 maxOutputTokens belt-and-suspenders).
- `openrouter.test.ts` pins the three contracts above.

## Depends on

- none. Prefer landing after BOOP-307 to avoid rebasing sdk.ts
  twice in a row.
