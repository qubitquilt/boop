# BOOP-306: runner — aggregate usage + true step count via getUsage()

## Status

Landed in the OpenRouter + audit-hardening wave (`4ffe6ff`, squashed from `feature/local-run-improvements`). Exit-criterion verification: not recorded.


## Goal

Fix LLM telemetry under-reporting for tool-using calls. `callOpenRouter`
reads `getResponse().usage`, which carries the **final round only**.
For the experts and narrator (up to 10 tool turns), the tokens and
cost of turns 1..N-1 never reach the dashboard.

## Background

- `apps/runner/src/lib/openrouter/sdk.ts:333-334` +
  `sdk.ts:383` — `extractUsage(await result.getResponse())`.
- The installed `@openrouter/agent` 0.9.0 exposes
  `ModelResult.getUsage(): Promise<SessionUsageTotals>`
  (`node_modules/@openrouter/agent/esm/lib/model-result.d.ts:1309`),
  which aggregates **every model call in the loop**:
  `{ inputTokens, outputTokens, totalTokens, cachedTokens,
  reasoningTokens, cost?, modelCalls }` (verified in
  `esm/lib/hooks-schemas.d.ts:87-95`). It never rejects; on a failed
  run it returns the totals accrued so far.
- Side finding: `stepCount` (sdk.ts:370-378) is
  `getToolCalls().length + 1` — that counts tool *calls*, not turns.
  A turn with 3 parallel tool calls reports step 4. `modelCalls`
  from the aggregate is the true count.
- Found in the 2026-09-09 OpenRouter SDK audit.

## Scope

1. `sdk.ts`: consume `result.getUsage()` alongside
   `result.getResponse()`.
2. `usage.ts`: add a mapping from `SessionUsageTotals` (camelCase)
   onto the existing snake_case contract (`prompt_tokens`,
   `completion_tokens`, `total_tokens`, `cached_tokens`,
   `reasoning_tokens`, `cost`). The dashboard wire contract must
   not change.
3. Keep per-round detail (`costDetails`, `serverToolUseDetails`,
   `request_id`) sourced from `getResponse()` — the aggregate does
   not carry them. Merge both sources.
4. `stepCount`: prefer `usage.modelCalls`; keep the tool-call
   derivation as fallback when `modelCalls` is 0.
5. The orchestrator's "exit" log line (`tokens_in` / `tokens_out`)
   needs no shape change — the numbers become loop totals.

## Non-goals

- No dashboard field changes (receiver contract is frozen).
- No retry behavior changes (BOOP-307).

## Acceptance

- Test with a fake `ModelResult` whose final-round usage differs
  from the aggregate: telemetry reports the aggregate.
- `stepCount` equals the injected `modelCalls`.

## Related

- BOOP-305 (retries) is independent; this lands first (smaller diff).
