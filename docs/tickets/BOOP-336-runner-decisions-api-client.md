# BOOP-336: runner — Decisions API client (Jev) foundation  — **LANDED**

## Goal

Add a typed decision client for OpenRouter's Decisions API so
the call sites that ask a narrow question and extract a label
from the reply can branch on a typed answer instead. Lands
inert: no call site changes in this ticket.

## Background

The runner makes eleven LLM call sites. Three of them are not
asking for prose — they are asking a closed question and
parsing the answer out of whatever the model felt like
returning:

| Call site | Wants | Parses with |
|---|---|---|
| `classify.ts:205` | 1 of 7 PR types + top-3 of 28 skill names | `parseClassifyReply` → `normalizeClassification` → `normalizeRanked` → `snapExpertName` |
| `validate.ts:157` | per finding: `confirmed`/`rejected`/`revised` + severity | `parseVerdicts` → `safeJsonParse` + enum guards |
| `scripts/resume.ts:314` | a subset of known expert names | fence-strip regex + `JSON.parse` |

Jev (`typesafe/jev-1.13`, via `POST
https://openrouter.ai/api/alpha/decisions`) answers `choice`,
`noul`, and `score` questions against one shared `state` and
returns typed values plus per-option probabilities and a
confidence figure. There is no string to parse and no
free-text escape hatch.

Why this fits boop specifically:

- Same account, same key, same host. `openrouter.ai` is
  already in the runner's egress allowlist
  (`apps/k8s/base/network-policy.yaml:330`), so **no new
  secret and no manifest change**.
- Every question in a request is evaluated against the same
  state independently, so one request can carry one question
  per finding. That is what makes the validator swap cheap.
- Instructions can point at a field with a backticked path,
  so a question can address `findings[3]` without the
  question id being sent to the model.

## Scope

1. **`lib/decisions/types.ts`** — the request and response
   shapes exactly as OpenRouter documents them, discriminated
   on `type`:

   | Question | Requires | Returns |
   |---|---|---|
   | `noul` | `instructions` (optional `criteria: {true, false}`) | `noul` (0–1) — **no `confidence`, no `probabilities`** |
   | `choice` | `instructions` + `criteria` object | `choice` (required), `probabilities` + `confidence` (both optional) |
   | `score` | `instructions` + ordered `criteria` array | `score` (required), `probabilities` + `legend` + `confidence` (all optional) |

   Plus `usage: {input_tokens, output_tokens, cost}` and the
   envelope `id`, `model`, `provider`. No `any`, no guessed
   payload shapes — the repo is strict TypeScript with
   `noUncheckedIndexedAccess`.

2. **`lib/decisions/client.ts`** — `callDecisions(req, deps)`.
   One POST through `deps.fetch`. Auth reads
   `deps.env.OPENROUTER_API_KEY`, the same value
   `callOpenRouter` reads (`openrouter/sdk.ts:135`), set at
   `workflow.ts:888` from the mounted secret file or the
   tenant BYOK key. App-identity headers come from the
   existing `buildAppIdentity` (`openrouter/sdk.ts:958`). Set
   `session_id: ctx.jobName` so one run's decisions group in
   OpenRouter Broadcast.

   No agent loop, no step cap, no tools. A decision is one
   HTTP round trip with a 5s ceiling — the 30s
   `CLASSIFY_TIMEOUT_MS` class of timeout is a chat-model
   problem this endpoint does not have.

3. **Retry** — `429`, `524`, `529`, `5xx`, and `402`, the
   same code list and backoff as `sdk.ts:355-375`. `402` is
   the in-flight-budget exhaustion the 2026-08-29 cascade hit.
   Bounded by one wall-clock budget, not per-attempt.

4. **Breaker** — three consecutive failures open the circuit
   for the rest of the Job. Every later call short-circuits to
   the caller's fallback with no request issued. Mirrors
   `ArtifactState`'s breaker (`artifacts.ts:268`). The
   endpoint is `/api/alpha`; one bad ten minutes must not add
   forty failed calls to a single run.

5. **`lib/decisions/policy.ts`** —
   `Record<DecisionName, {enabled, minConfidence, fallback}>`.
   Thresholds are data, not code. TypeSafe documents that
   numeric score spacing on `jev-1.13` is weakly calibrated,
   so the only honest place for a threshold is a table an
   operator can read and later tune against the run log.

6. **`types.ts`** — `Deps.decide?: (req) => Promise<Response>`
   as the test seam, beside the existing
   `Deps.callOpenRouter?` (`:378`), plus the `DecisionName`
   union. Tests inject canned answers; production resolves the
   real client, the same lazy-import pattern `classify.ts:226`
   already uses.

7. **Telemetry** — one `LensTelemetry` row per decision,
   `lens: "decisions:<name>"`, `provider` from the response,
   `costUsd` straight from `usage.cost`. `postLensTelemetry`
   (`dashboard.ts:128`) forwards the row unchanged. Record the
   resolved `model` verbatim (`typesafe/jev-1.13-20260917`) so
   a model bump shows on the dashboard instead of passing
   silently.

8. **Config** — `BOOP_DECISIONS_ENABLED` (`0` disables the
   module), `BOOP_DECISION_MODEL` (default
   `typesafe/jev-1.13`), `BOOP_DECISION_MIN_CONFIDENCE` (global
   default). Read in `loadConfig` where `BOOP_VALIDATE_ENABLED`
   is read (`config.ts:446`). The sibling Job-template knobs are
   not in `jobbuilder.go` either, so **no receiver change is in
   scope** — that is the surrounding idiom.

9. **Tests** — `lib/decisions.test.ts` beside the module, not
   only in `src/index.test.ts`.

## Non-goals

- No call site changes. This ticket lands with zero requests in
  production; BOOP-337 onward turn it on.
- No shadow mode. BOOP-336/337 swap directly with fail-forward.
- No `provider` routing preferences, no BYOK split, no new
  secret, no netpol change, no `jobbuilder.go` change.
- No batching helper. Two call sites want one question each
  from a whole state, and one wants N — the API already does
  the batching.

## Acceptance

- A fake `deps.fetch` captures the request: method, path,
  `Authorization`, `model`, `state`, and `questions` all
  round-trip byte-identical to the input.
- Each primitive parses into its typed arm. A malformed answer
  throws; it never yields a partially-populated object.
- `429` then `200`: one response served, no error surfaced.
- Three consecutive `500`s open the breaker; the fourth call
  issues no request and returns the fallback.
- `deps.env.OPENROUTER_API_KEY` unset: the call throws with
  the same message shape as `callOpenRouter` (`sdk.ts:137`).
  No unauthenticated request is sent.
- `BOOP_DECISIONS_ENABLED=0`: `callDecisions` short-circuits
  without a request.
- A served decision posts one `decisions:<name>` lens row
  whose `costUsd` equals the response's `usage.cost`.
- `pnpm --filter boop-runner test` and `pnpm typecheck` green.

## Related

- BOOP-337 (classify swap), BOOP-338 (validator swap),
  BOOP-339 (decisions behind prose), BOOP-340 (new decisions)
  — all consume this client.
- BOOP-306/307/312 (retry and provider routing) — the retry
  code list is copied deliberately rather than re-derived.

## Depends on

- none.

## Shipped as

`apps/runner/src/lib/decisions/{types,client,policy}.ts`, with
`Deps.decide` / `Deps.decideLensTelemetry` on the deps bag and
`decisionModel` on `Ctx`. The module brake is read from
`Deps.env` by `isDecisionEnabled` at the gate rather than
duplicated on `Ctx`.
`decisions.test.ts` (26 tests).

Two corrections to the plan above, both from the live OpenRouter
schema rather than the prose: a `noul` answer carries **no**
`confidence` field, so `answerProbability` returns the `noul` value
itself; and `choice.probabilities` / `confidence` are optional, so
every reader handles their absence. `policy.ts` deliberately has no
`fallback` column — each call site's fallback is a different shape
and a column no code reads is worse than none.
