# BOOP-343: runner — validator verdicts via the Decisions API  — **LANDED**

## Goal

Replace the validator's chat-completion verdict array with one
typed decision per finding, and make "the validator had no
evidence" a measurable outcome instead of an invisible one.

## Background

`llmPass` (`validate.ts:157`) sends up to 40 findings
(`VALIDATE_MAX_FINDINGS`, `:40`) plus up to three expert stream
digests, and parses a `{"verdicts": [...]}` object through
`parseVerdicts` (`:302`). Its `reason` field is audit-only
prose stamped onto `validatorReason` (`:392`, `:411`, `:416`)
and read by no decision logic.

The 2026-09-09 higharc/canon#1 run spent 378 events confirming
10/10 findings with zero rejections — BOOP-316 item 3. The
digests that exposed it are now on disk (BOOP-315) and the
validator reads them (`loadExpertEvidence`, `:125`), so the
rubric has the evidence it was missing; it just cannot report
that it found none.

A `choice` over `confirmed`/`rejected`/`revised` has no
free-text escape hatch. "I have no useful signal" becomes a
first-class answer instead of something the model has to fake a
`confirmed` to express.

## Scope

1. **State** — `{findings: [...], evidence: {...}}`, carrying
   the same content `buildValidatePrompt` (`:221`) renders
   today, structured rather than flattened. The 40-finding cap,
   the 500-char body cap, and the 2 000-char × 3 digest caps
   (`:41`, `:50-51`) all stay: they are what keeps the request
   inside the 32k state budget.

2. **One request, three questions per surviving finding** (≈120
   at the cap):

   - `v_<id>` — `choice{confirmed, rejected, revised}`.
   - `s_<id>` — `choice{blocking, follow-up, optional, info}`,
     applied only when `v_<id>` is `revised`, matching the
     current contract.
   - `e_<id>` — `noul`: "is there enough evidence in `evidence`
     to judge this finding?"

   Each question's instructions address its finding by
   backticked path. Question ids are ours; the model never sees
   them, so the full self-contained question lives in
   `instructions`.

3. **`reason` becomes the calibration** — `p(rejected)=0.18
   conf=0.74` on `validatorReason`. The audit trail survives and
   is now numeric, which is what lets BOOP-345 tune a threshold
   against the distribution this ticket starts recording.

4. **Fail-forward, per finding, unchanged** — a missing answer,
   an `e_<id>` noul under `policy.minConfidence`, or a request
   error leaves that finding `confirmed` with
   `VALIDATOR_FALLBACK_REASON` (`:53`, `:208-218`). A request
   error still confirms all of them at once, as today. No path
   can remove a finding that the current code would keep.

5. **Untouched** — the mechanical pre-pass (`:74-118`) still runs
   first and still rejects a finding whose path is not in the
   diff, ahead of any request. `loadExpertEvidence` keeps its
   digest caps.

6. **Untouched loop** — `BOOP_META_REVIEW_PASSES`, the
   zero-change stop (`workflow.ts:1660`), the `verdictSignature`
   repeat stop (`:1673-1679`), and the no-fresh-work stop
   (`:1530-1535`) are unchanged.

7. **Tests** — extend `validate.test.ts`; keep the fail-forward
   assertions and add a decision-path twin per failure mode.

## Non-goals

- Changing the `confirmed`/`rejected`/`revised` vocabulary or
  the four severities.
- Prose reasons, or any summary the narrator reads. The reason
  is a ledger field, not copy.
- `defaultMetaReview` (`experts.ts:916`) — the
  `BOOP_VALIDATE_ENABLED=0` path is untouched.
- Streaming or per-finding requests. One request with N
  questions is the reason this is cheap.

## Acceptance

- Three findings answering `rejected`, `revised`+`blocking`,
  and `confirmed`: verdicts map one to one, the revised
  finding takes the decision's severity, and no finding carries
  a severity the decision did not return.
- A finding with no `v_<id>` answer comes back `confirmed` with
  `VALIDATOR_FALLBACK_REASON`.
- `e_<id> = 0.2`, below threshold: that finding stays
  `confirmed` even when `v_<id>` is `rejected`.
- `deps.decide` throwing: every finding `confirmed`, one log
  line, no retry storm (the client breaker absorbs it).
- The 40-finding cap still truncates; the 41st finding is never
  sent and defaults to `confirmed`.
- `validatorReason` is non-empty on every verdict and contains
  the returned probability.
- The mechanical pre-pass rejects a path-not-in-diff finding
  without issuing a request for it.
- `pnpm --filter boop-runner test` and `pnpm typecheck` green.

## Related

- BOOP-341 (the client this calls).
- BOOP-316 item 3 (the rubber-stamp run this answers) and
  BOOP-315 (the stream digests it reads).
- BOOP-329 (the lens-side anchor gate), which reduces findings
  before the validator sees them.

## Depends on

- BOOP-341.

## Shipped as

`validate.ts`: `buildValidateState`, `buildValidateQuestions`,
`llmPass` rewritten onto the decision client, `verdictReason`
stamping the numeric calibration. `buildValidatePrompt`,
`parseVerdicts` and `normalizeVerdictSeverity` are gone.
`VALIDATOR_TIMEOUT_MS` went with them — a decision has a 5s ceiling.

One thing the plan did not anticipate: the `e_<id>` evidence noul
gates the verdict, not just the record. A finding the model could
not ground stays `confirmed` even when `v_<id>` says `rejected`,
because "no signal" is not evidence that a finding is bad. The low
probability is logged so the distribution is measurable — which is
the recording the 2026-09-09 rubber-stamp run could not produce.
