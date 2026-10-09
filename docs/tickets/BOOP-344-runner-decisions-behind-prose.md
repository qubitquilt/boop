# BOOP-344: runner — typed decisions behind prose stages  — **LANDED**

## Goal

Pull the four decisions that are currently smuggled through
prose out of the chat calls that produce the prose.

## Background

Four decisions already exist inside this pipeline, carried as
strings and recovered with regexes or silent defaults:

| Decision | Today | Failure mode today |
|---|---|---|
| Narrator confidence | `=== CONFIDENCE ===` line, regex-parsed, unrecognized values become `medium` (`openrouter/parser.ts:328-332`) | a garbled line reads as `medium`, which reads as "fine" |
| Expert severity | `normalizeSeverity` (`experts.ts:525`) | anything outside the enum silently becomes `info` |
| Unparsed expert reply | `parseExpertResponse` (`:488-505`) synthesizes an `info` finding titled `"<skill> (unparsed response)"` whose body is the raw model text | it flows through kill-filter → validator → narrator as if it were real content |
| Borderline kill-filter drop | `killFilter` (`kill_filter.ts:116`) drops on no-location, short body, duplicate `(path,line,lens)` | a borderline match is decided by a word count |

The severity demotion is the sharpest of the four: severity
drives the kill filter's rejection accounting, the rule
escalator's Blocking promotions (`rule_escalate.ts:77`), the
narrator's re-tiering, and the summary table's tier column. One
silent `→ "info"` corrupts five downstream consumers at once,
and nothing records that it happened.

## Scope

1. **Narrator confidence** — one `choice{high, medium, low}`
   after a successful parse, over the rendered draft. The call
   lives in `runNarrator` (`openrouter/orchestrator.ts:39`),
   **not** in `finalizeReview`, so `parser.ts` stays a pure
   function and the BOOP-322 polisher path — which calls
   `parseReviewOutput` directly on its re-parsed draft
   (`ste-lint-runner.ts:338`) — is untouched. The regex read
   stays as the fallback, and the `medium` default stays for a
   missing answer, so behaviour is identical when the decision
   is unavailable.

2. **Expert severity backstop** — a
   `choice{blocking, follow-up, optional, info}` per finding,
   fired **only when `normalizeSeverity` demoted**. The normal
   path costs zero decision calls. A demotion that is now
   overridden also gets a log line, so the silent-corruption
   case becomes visible in the run log.

3. **Unparsed-finding catch** — one `noul` per synthesized
   `(unparsed response)` finding: "is this an actionable review
   finding?". Below threshold the finding is dropped and the
   drop is recorded in the rejected ledger. No call fires when
   no findings were synthesized, which is the normal case.

4. **Kill-filter borderline bucket** — every mechanical rule in
   `killFilter` stays. Only the findings a rule drops on a
   *borderline* match (near-duplicate `(path,line,lens)`,
   location present but body under the word floor) get one
   `noul` each: a low probability reinstates the finding, a
   high probability confirms the drop. A drop by an
   unambiguous rule never issues a request. `killFilter` keeps
   its synchronous signature; the borderline pass is a separate
   exported function the stage calls afterwards.

5. **Telemetry** — each of the four posts its own
   `decisions:<name>` lens row, so the dashboard can separate
   "the polisher drifted" from "the confidence call failed".

6. **Tests beside each module** — `orchestrator`/`parser`,
   `experts`, `kill_filter`. Not only `workflow.test.ts`.

## Non-goals

- Retyping the walkthrough, the narrative, or the polisher
  output. Prose is their product; a typed envelope would change
  what they are for.
- Deleting the mechanical kill rules. They are the fast path
  and they are deterministic.
- Changing what the narrator writes, or the STE thresholds.
- Moving confidence into the validator. The badge is a narrator
  output.

## Acceptance

- A narrator reply whose confidence line is `weird` still
  yields `medium` with the decision unavailable, and yields the
  decision's answer when one is returned.
- An expert response with `severity: "catastrophic"` and a
  `blocking` decision answer yields `blocking`; with no
  decision call available it still yields `info`, and logs the
  demotion.
- A synthesized `(unparsed response)` finding with a high noul
  flows on exactly as today; with a low noul it is dropped and
  appears in the rejected ledger.
- A borderline near-duplicate with a low noul is reinstated; one
  with a high noul is dropped; a drop by an unambiguous rule
  issues no request.
- With `BOOP_DECISIONS_ENABLED=0`, all four paths produce
  byte-identical output to today.
- `pnpm --filter boop-runner test` and `pnpm typecheck` green.

## Related

- BOOP-341 (the client these call).
- BOOP-303 (the fallback review when narration fails), BOOP-322
  (the polisher's small-drift budget).

## Depends on

- BOOP-341.

## Shipped as

`lib/decisions/backstops.ts`, wired at four sites: `runNarrator`
(confidence), both `parseExpertResponse` callers in `experts.ts`
(severity backstop + unparsed catch), and `killFilterSubStage` in
`workflow.ts` (borderline). `parseExpertResponse` now also returns
`demotedSeverity`, since it is the only place that knows
`normalizeSeverity` fired. `parser.ts` is untouched.

One correction: the plan described a near-duplicate
`(path,line,lens)` kill rule. No such rule exists — `killFilter`
has exactly two (no `path:line`, body under 5 words) and its header
says a same-location dedup is deliberately absent. The borderline
bucket therefore keys off the body-length rule only, and treats a
drop within two words of the floor as borderline.
