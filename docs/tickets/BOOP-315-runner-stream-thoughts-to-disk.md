# BOOP-315: runner — stream expert thoughts + actions to disk

## Status

Landed in the OpenRouter + audit-hardening wave (`4ffe6ff`, squashed from `feature/local-run-improvements`). Exit-criterion verification: not recorded. Authored there as `3644edb`.


## Goal

Persist the SDK's streaming events (reasoning deltas, tool
calls, tool results, message deltas) for every dispatch
stage to the artifact so an operator chasing a slow,
expensive, or crashed expert can see exactly what they were
thinking and doing — including the partial stream that
survives a failed call.

## Background

The 2026-09-09 higharc/canon#1 second run shipped 11 findings,
$0.121, 18.3 min, 26 tool turns across 3 experts. The artifact
held the conclusions but not the reasoning. When an operator
asks "why did the migration expert spend 12 turns on
cmd/canon-migrate/main.go before producing a finding?", the
answer is not in any artifact file.

The SDK already exposes `result.getItemsStream()` (typed union
of `StreamEvents`: `response.created`, `response.output_item.added`,
`response.content_part.delta`, `response.output_item.done`,
`response.done`). None of them are persisted today.

## Five-failure decomposition

This ticket addresses 3 of 5 review-run failures directly:

| # | Failure | Addressed by BOOP-315? |
|---|---|---|
| 1 | findings.json double-counts duplicate findings | No — separate ticket |
| 2 | author regressed (smoke.sh v2 wrapper) | No — captured naturally |
| 3 | reasoning captured but invisible | **Yes** (summary digest) |
| 4 | no failure visibility on expert crash | **Yes** (partial stream preserved on throw) |
| 5 | tool concurrency invisible | **Yes** (stream shows queue events) |

## Scope

1. **Two files per dispatch stage.** New artifact files under
   `<outDir>/streams/<runId>/<stage>/`:
   - `<stage>.jsonl` — one JSON line per `StreamEvents` event,
     raw SDK shape. No schema invention.
   - `<stage>.summary.md` — human-readable digest: every
     tool call (name, args preview, result preview, duration),
     every reasoning block (length, first 200 chars), message
     deltas (text + length), with timestamp deltas between
     events. Capped at 100 KB; soft warning in the manifest if
     truncated.

   `<stage>` is one of `walkthrough | classify | <expert-name>
   | narrate | ste-polisher | validator` (the existing dispatch
   stage names).

2. **Wire via `CallDeps.streamSink`.** New optional field on
   `CallDeps`:
   ```ts
   streamSink?: { path: string; runId: string; stage: string }
   ```
   When present, `callOpenRouter` opens the JSONL file before
   the call, for-awaits `result.getItemsStream()` concurrently
   with `getText`/`getResponse`/`getUsage`, writes one JSON
   line per event (raw event + a `t` offset-from-call-start in
   ms), and closes on completion. The summary digest is
   generated from the JSONL on close — no extra SDK calls.

3. **Survive failures via try/finally.** The stream file is
   opened in the `try` block and closed in a corresponding
   `finally` block — the catch block does NOT need to know
   about streams. A partial stream survives any throw: SDK
   error, AbortError, maxCost stop, maxTokensUsed stop. This
   is the smoking-gun case (Failure 4) — the operator opens
   the last 50 lines of `<stage>.jsonl` to see what the expert
   was doing when they crashed.

4. **Per-stage injection in workflow.** `workflow.ts`
   constructs the per-stage `streamSink` once per stage and
   threads it through `deps` to:
   - `walkthrough.ts` (`generateWalkthrough` / walkthrough
     generation)
   - `classify.ts`
   - `experts.ts` (per expert — `<expert-name>` stage)
   - `validate.ts` (meta-review validator)
   - `openrouter/orchestrator.ts` (`runNarrator`)
   - `ste-lint-runner.ts` (STE polisher)

   The dispatch stage already constructs `expert-progress.json`
   for resume; adding `<runId>` is one extra field on the
   runtime `deps` (already threaded by `index.ts:248`).

5. **No cap on raw JSONL.** A runaway expert is bounded by
   `stepCap = 25` and each step's output is bounded. Soft
   warning at 1 MB if the file exceeds it (recorded in the
   manifest, no truncation). The summary digest keeps a 100 KB
   hard cap.

6. **Manifest entry.** `artifact.manifest.json` adds a
   `streams` block:
   ```json
   {
     "dir": "streams/<runId>/",
     "stages": [
       { "stage": "walkthrough", "events": 412, "bytes": 38421, "summaryBytes": 8421 },
       { "stage": "scenario-walk", "events": 1842, "bytes": 187432, "summaryBytes": 18432 }
     ]
   }
   ```
   Stages without a stream (test runs, single-shot paths) are
   omitted. `bytes` is the raw JSONL size; `summaryBytes` is
   the summary size.

7. **Tests** — six cases:
   - Stream file written on success: every event in
     `getItemsStream()` produces one JSONL line; line count
     matches.
   - Partial stream preserved on thrown error: a fake
     `callModel` that throws after N events leaves N JSONL
     lines on disk; the throw surfaces normally.
   - AbortError: stream closes cleanly; partial stream
     preserved.
   - streamSink absent: no file written, no error.
   - Summary digest: lists every tool call + reasoning block
     + message delta with duration; truncates at 100 KB.
   - Manifest entry: appears when stages emitted; omitted
     when none did.

## Non-goals

- Live streaming to the dashboard. This ticket writes to disk
  only. A real-time dashboard view is a separate ticket
  (would need an SDK hook + a websocket relay).
- Filtering or redacting secrets from streams. The raw JSONL
  carries the full SDK payload including tool arguments. An
  operator reading a stream file is implicitly trusting the
  expert's tool calls; a future ticket can add redaction at
  write-time if needed.
- Migrating the existing `expert-progress.json` (Q3 2026 in-
  flight dispatch snapshot). The progress file remains the
  resume signal; streams are a parallel artifact. They could
  be merged in a follow-up but that's a refactor, not a
  fix.

## Acceptance

- A re-run of the higharc/canon#1 scenario on a fresh repo
  produces 6 stream directories (`walkthrough`, `classify`,
  3 experts, `narrate`).
- A deliberately-failed expert call (fake throws after 5
  events) leaves 5 JSONL lines on disk and surfaces the
  error normally. Operator can read the partial stream.
- A 30-step slow expert produces a complete JSONL (soft-
  warned at 1 MB in the manifest) and a truncated-but-readable
  summary.

## Effort

~370 lines including tests. Bigger than my earlier 150-line
estimate because the summary digest is most of the work,
not the streaming wire-up.

## Related

- 2026-09-09 higharc/canon#1 second run audit (this ticket's
  trigger).
- BOOP-309 (prompt caching) — the cached prefix is what makes
  expert iteration affordable; streams let the operator see
  what they were doing during each cache-hit round.
- BOOP-313 (robust per-expert failure detail) — covers the
  structured failure; BOOP-315 covers the partial stream
  before the failure. Together: a failed expert leaves both
  `expert-failures-detail.json` (the why) and a partial
  `streams/<expert>/<expert>.jsonl` (the what-they-were-doing).

## Depends on

- none.
