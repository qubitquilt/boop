# BOOP-408: runners — `auto_fix` flag + fix stage skeleton + budget slice

## Goal

The stage and the switch, both doing nothing. A new `fix` macro stage sits
between `inlines` and `cleanup`, gated on the `auto_fix` feature flag; the
budget slice it will consume is parsed and logged at boot. Flag off, the
pipeline is byte-identical to today.

## Background

The flag system is BOOP-287's and needs no receiver change: keys are
free-form strings end to end — `feature_flags` rows → `ResolveFeatureFlags`
(`internal/store/feature_flags.go`) → `resolveFeatureFlagsForSubmit`
(`handler.go`) → `BOOP_FEATURE_FLAGS_JSON` on the Job (`jobbuilder.go`) →
`ctx.featureFlags` (`lib/config.ts`, `parseFeatureFlags`). The runner-side
contract is `lib/flags.ts`: the key constants and `RUNNER_FEATURE_FLAG_KEYS`,
which `flags.test.ts` asserts against.

The stage list is `STAGES` in `lib/workflow.ts` (handshake → fetch → sniff →
summary → inlines → cleanup). There is no separate stage-gating mechanism to
discover — the established skip idiom is the STE polisher's: the stage's
`run()` checks its switch and returns ("Skipped entirely when
steLintEnabled=false"). This ticket uses the same idiom.

## Design

### Flag

```ts
export const FLAG_AUTO_FIX = "auto_fix";
// RUNNER_FEATURE_FLAG_KEYS gains FLAG_AUTO_FIX
```

### Stage

`fix` slots after `inlines`, before `cleanup`: the review has shipped (summary
+ inlines posted), so nothing the fixer does can cost the review.
`statusStage: null` — no new status emoji in v1; the mirrored `STATUS`
contract between receiver and runner stays untouched. `run()` early-returns
on `!isEnabled(ctx.featureFlags, FLAG_AUTO_FIX)` with one skip log line and
no status PATCH.

Empty selection also short-circuits: flag on, nothing mechanically fixable →
no agent call, no commit, no comment. Silence is correct; the review already
spoke.

### Budget slice

`config.ts` gains:

| Var | Default | Meaning |
|---|---|---|
| `BOOP_AUTOFIX_DEADLINE_MS` | 1_200_000 (20 min) | the whole fix stage's wall-clock ceiling |
| `BOOP_AUTOFIX_MAX_ITERATIONS` | 4 | edit → run tests → read failures cycles |
| `BOOP_AUTOFIX_MAX_FILES` | 10 | files the fix diff may touch |
| `BOOP_AUTOFIX_MAX_LINES` | 200 | changed lines the fix diff may contain |

The boot log prints the worst-case arithmetic — review ceiling (25 min) +
fixer slice + ~5 min posting headroom against the Job deadline — in the
`runner-budget` pattern the STE polisher loop already uses (`index.ts`). It
is advisory: the deadline itself is the tenant's
`runner_resources.active_deadline_seconds`, tuned in the settings UI, so the
receiver needs no code when a tenant raises it — but `docs/operations.md`
must say that a longer fixer slice holds the repo Lease longer (BOOP-216;
the Lease is held for the Job's entire duration and the
`leaseDurationSeconds` TTL does not clear it).

## Non-goals

- No fixer logic, no skill file, no git — the stage body is the gate plus a
  handoff to BOOP-411's module.
- No receiver change of any kind. The flag key is typed into the settings
  surface the same way `code_graph` was.
- No new status emoji / stage label; the STATUS contract is deliberately
  untouched.

## Acceptance

- Integration test: flag absent → the run's stage trace and GitHub side
  effects are identical to today (the stage logs one skip line, PATCHes
  nothing).
- Flag on with a stubbed fixer → the boot log carries the budget-arithmetic
  line; the stage runs and its no-op path exits cleanly.
- Knob parsing: unset → defaults; garbage → defaults (existing parse
  helpers).
- `pnpm --filter boop-runner test` and `make -C apps/runner typecheck` green;
  `docs/development.md`'s Job-env change-impact row gains the four knobs in
  the same commit.

## Effort

~150 lines including tests. The only subtle part is proving byte-identical
behavior with the flag off — that assertion is the ticket.

## Related

- BOOP-287 — the flag system this consumes
- BOOP-409 / 410 / 411 / 412 — what fills the stage
- BOOP-216 — the Lease a longer slice holds
- BOOP-322 — the polisher, whose skip idiom and budget log this follows
