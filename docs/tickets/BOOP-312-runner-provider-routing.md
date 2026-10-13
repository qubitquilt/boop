# BOOP-312: runner — provider routing + model fallback arrays

## Status

Landed in the OpenRouter + audit-hardening wave (`4ffe6ff`, squashed from `feature/local-run-improvements`). Exit-criterion verification: not recorded. Authored there as `e1ad74d`.


## Goal

Wire two cheap, high-leverage OpenRouter capabilities into every
runner dispatch: a model fallback array and explicit provider
preferences. The agent SDK passes both through to OpenRouter's
Responses API natively — no manual orchestration needed.

## Background

From the 2026-09-09 SDK audit. OpenRouter API features relevant
to a production pipeline:

- `models: ["model-a", "model-b"]` on the request — OpenRouter
  tries them in order on error / moderation / rate-limit /
  downtime (works on Chat AND Responses).
- `provider: { order[], allowFallbacks (default true),
  requireParameters, dataCollection: "allow"|"deny", zdr,
  only[], ignore[], quantizations[], sort: "price"|"throughput"|
  "latency"|{by, partition}, preferredMinThroughput,
  preferredMaxLatency, maxPrice }` (camelCase in the SDK).
- Both fields are part of `ResponsesRequest` (verified in the
  installed 0.9.0 types and the 0.13.7 client SDK).

Current state: every call passes `model: <single string>` only.
A 429 on the walkthrough model drops the call; a fallback array
would let OpenRouter retry on a cheap secondary before the
runner-level 3-attempt loop (BOOP-307) even starts.

## Scope

1. `sdk.ts`: thread `models?: string[]` and `provider?: ...`
   through `CallDeps`. Forward verbatim into the callModel
   request (the SDK passes them through to OpenRouter).
2. `types.ts`: extend `CallDeps` with the two optional fields.
3. `config.ts`: read runner-wide defaults from env so operators
   can pin a fallback list without code changes:
   - `BOOP_OPENROUTER_MODEL_FALLBACKS` (comma-separated)
   - `BOOP_OPENROUTER_PROVIDER_SORT` ("price"|"throughput"|"latency")
   - `BOOP_OPENROUTER_PROVIDER_QUANTIZATIONS`
     (comma-separated; e.g. `fp8,int4` for cost-floor)
   - `BOOP_OPENROUTER_PROVIDER_REQUIRE_PARAMETERS` ("true"|"false")
4. `config.test.ts`: cover the env parsers.
5. `openrouter.test.ts`: a fake `callModel` captures the
   request; assert the SDK forwards `models` and `provider`
   unchanged.
6. `callOpenRouter`: when `models` is set, **do not** also set a
   custom `provider.maxPrice` without operator intent — the
   field is a hard ceiling and a typo will silently fail every
   call.

## Non-goals

- Per-expert / per-lens fallback lists (one runner-wide default
  is enough to prove the path; per-lens tuning can land later).
- `zdr` (zero data retention) and `dataCollection` (these are
  policy decisions, not reliability levers).
- Sticky-routing `sessionId` (separate ticket once we measure
  cache effectiveness per BOOP-309).

## Acceptance

- A call with `models: [primary, fallback]` in deps: captured
  request carries `models: [primary, fallback]` and OpenRouter
  serves the secondary when the primary returns a retriable
  error.
- A call without `models`: captured request omits the field;
  behavior unchanged.

## Related

- BOOP-306 (independent; this lands alongside it).
- BOOP-307 (retry bounds; this is upstream of it — provider
  fallback retries cost-free at OpenRouter, BOOP-307's retry
  loop becomes the last-resort safety net).

## Depends on

- none.
