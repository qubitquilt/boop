# BOOP-348: store + runner — persist the validator's per-finding reason

## Status

Landed with the retrospective wave (`f426c63`). Exit-criterion verification: not recorded. The wave's rubric is unmeasured (BOOP-346; BOOP-429 runs the gate) and the sampler ships disabled.


## Goal

Persist `validator_reason` so a retrospective can tell **"the validator confirmed this finding, and here is why"** from **"the validator was unavailable, so everything was confirmed by default"**.

Today those two are the same row. `findings` has no column for the reason, so the distinction does not exist in production — and the fail-forward path makes the second case *more* common than it looks.

## Background

BOOP-316 added a per-verdict `reason` to the challenge pass and a `validatorReason` field on confirmed findings (`applyVerdicts`, `validate.ts:369-422`). It lands on `state`, and it dies there.

- `FindingVerdict = { id, verdict: "confirmed"|"rejected"|"revised", severity?, reason? }` (`types.ts:826`).
- `validatorReason` is stamped on confirmed findings **only when the reason is not the fallback** (`validate.ts:386-395`).
- `FindingVerdict` → `findingRequestItem` (`internal/webhook/findings.go:36`) drops it. `store.Finding` (`internal/store/findings.go:28`) has no column.
- The local artifact writer drops it too — `artifact-writer.ts:219-237` takes a projection of `Finding` and `validatorReason` is not in it.

So `findings.json` does not carry it either. The only surviving path is the *rejection* string `"validator: <reason>"` for rejected findings. Confirmed-with-rationale is not recoverable anywhere in production.

Meanwhile the validator **fails forward aggressively**: any failure returns every finding `confirmed` with `reason = VALIDATOR_FALLBACK_REASON` (`validate.ts:53`, `:162-166`). A 2026-08-31 retro records a live instance of the adjacent problem — the narrator failed and the review's confidence dropped to `low` even though the underlying findings were valid and acted on. That conflation of *model health* with *review substance* is invisible in the data, and this column is how a retrospective sees it instead of guessing.

## Scope

### 1. Migration v24 — `findings.validator_reason`

```sql
ALTER TABLE findings ADD COLUMN IF NOT EXISTS validator_reason TEXT;
ALTER TABLE findings ADD COLUMN IF NOT EXISTS validator_verdict TEXT;
```

`validator_reason` is the free-text reason (quoted verbatim in a retrospective). `validator_verdict` holds `confirmed | rejected | revised | unavailable` — the enum a retrospective filters on, so it does not have to parse prose to find the fail-forward cases.

`ALTER TABLE ... ADD COLUMN IF NOT EXISTS` keeps the v23→v24 path safe on a live table; the migration runner already wraps each version in a tx with `pg_advisory_xact_lock` (`migrations.go:1653`).

Bump `currentSchemaVersion` to 24 and add the `if v < 24 { ... }` block. Note v23 is BOOP-347 — this ticket stacks on it and the order matters for nothing but reviewability.

### 2. `internal/store/findings.go` — carry both columns

Add to `store.Finding`:

```go
ValidatorReason  string
ValidatorVerdict string
```

`ValidatorVerdict` defaults to `""` on write when absent (an older runner sends neither column). When the reason equals `VALIDATOR_FALLBACK_REASON`, the store writes `validator_verdict = "unavailable"` even if the runner said `confirmed` — the store is the last place that can normalize this, and a retrospective reading the column should not have to know the fallback sentinel.

Define the sentinel in Go too, mirroring `validate.ts:53`:

```go
// ValidatorFallbackReason must stay byte-identical to
// VALIDATOR_FALLBACK_REASON in apps/runner/src/lib/validate.ts.
const ValidatorFallbackReason = "validator unavailable"
```

Add a comment at both declarations saying they are a cross-language pair and which ticket owns a change if one moves.

### 3. `internal/webhook/findings.go` — accept and validate

- `findingRequestItem` gains `validator_reason` and `validator_verdict`.
- `validator_verdict` is CHECK-constrained at the store layer against the four values, mirroring how `review_feedback.category` is constrained (`migrations.go:1553`).
- `MaxBytesReader` stays 64 KiB. An unknown verdict string is **dropped, not coerced** — same discipline as `parseFeatureFlags` in the runner (`flags.ts:21`), which drops non-boolean values rather than guessing. A retrospective must not read a verdict that was never actually returned.

### 4. `src/lib/artifacts.ts` + `scripts/artifact-writer.ts` — stop dropping it

- `artifact-writer.ts`'s `findings.json` writer adds `validatorReason` to its projection so the local bundle carries it too. This is what makes BOOP-346's offline harness able to read pass-1 evidence.
- No change to `postFindings` — the runner already sends whatever `findingRequestItem` accepts.

## Non-goals

- **No change to the validator's fail-forward behavior.** Failing forward is correct: a validator outage must not delete a review's findings. This ticket makes the fallback *visible* so a retrospective can discount those runs, not so the runner can stop falling forward.
- No new validator prompt work. That is a tuning question the retro raises, not one this ticket answers.
- No retro consumer. BOOP-346's evidence packet reads the column; this ticket only makes it exist.

## Acceptance

- A validator-available run writes `validator_verdict='confirmed'` plus the reason on confirmed findings.
- A run where the validator throws writes `validator_verdict='unavailable'` on every finding, regardless of what the runner sent for the verdict.
- `GET /api/runs/{id}/findings` returns both fields; the tenant run-detail findings tab renders the verdict as a badge (`high` first, then `confirmed`/`revised`/`unavailable`).
- A runner payload with neither field leaves both columns empty rather than writing a placeholder.
- An unrecognized `validator_verdict` string stores empty and does not fail the POST.
- The local bundle's `findings.json` carries `validatorReason` on posted and rejected entries.

## Effort

~180 lines including tests.

## Related

- BOOP-316 — the ticket that created `validatorReason` and left it unpersisted
- BOOP-347 — the other missing effectiveness column (`prior_findings`)
- BOOP-346 — reads both columns; its autopsy pass surfaces the `unavailable` share directly
- `docs/retros/2026-08-31-pr221-7031b93.md` — "This conflates 'model health' with 'review substance'", the same class of bug this column makes measurable