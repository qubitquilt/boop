# BOOP-400: runners — fixer agent loop

## Goal

The fix stage's engine: select findings → prep caches → one tool-using agent
edits the tree and runs the repo's test suite → failures fed back → iterate
inside the budget slice → hand a bounded working tree to BOOP-401. Every stop
path returns the best effort; the review already posted and must never pay
for the fixer's failure.

## Background

The closest precedent is the STE polisher (`agents/ste-polisher.md` + the
adaptive loop): a dedicated agent file, a bounded loop, every exit returns
the best draft seen. The fixer adds the edge the polisher lacks — command
output from the repo itself as feedback — and the risk the polisher lacks:
its edits become a commit. That is why 385 (caches), 387 (selection/bounds)
and 388 (read-only git) must land first: the loop is only as safe as its
inputs.

## Design

### The skill file

`apps/k8s/base/runner-config/skills/boop/agents/auto-fixer.md` joins the
catalog, following the ste-polisher wiring exactly: a ConfigMap key, the
hand-written prefix entry in `jobbuilder.go`'s ConfigMap items block (the
comment there explains `gen-skill-index.ts` never recreates that block), and
the `bun scripts/gen-skill-index.ts` regen. The voice contract governs the
commit message the agent proposes; the runner formats the final message
(390).

The prompt's mechanical gate, in order:

1. **Optional findings:** fix.
2. **Blocking findings:** fix only when the fix is mechanical and the suite
   proves it — the test run is the gate, not the model's confidence.
3. **Anything needing product judgment:** leave it, and report it as skipped
   with a one-line reason. Skipped is a first-class outcome, not a failure.

### The loop (`lib/autofix.ts`)

```
prepareToolchainCaches (385)
selectFixableFindings  (387)
loop (≤ BOOP_AUTOFIX_MAX_ITERATIONS, wall clock ≤ BOOP_AUTOFIX_DEADLINE_MS):
  one tool-using agent call (file edits + run_command under 399's surface)
  run the suite; parse failures to the output cap
  failures → back into the agent's context
enforceDiffBounds (387) over the resulting diff
hand off to 390 with the structured report:
  { fixed: [...], skipped: [{finding, reason}], testFailed: bool }
```

One agent call per iteration, sequential — no fan-out; the budget slice is
small and the failure mode of parallel edits to one tree is merge noise.
Failure telemetry rides the existing lens POST as `lens: "autofix"` (tokens,
cost, steps, iterations) so the dogfood can price the feature per PR.

### Fail-forward

Any throw — SDK, git, bounds — becomes an errlog + a structured report and
the stage returns. `postDashboardStatus` stays `done`; the run's exit state
is untouched. Same rule as the polisher: a partially-fixed tree ships
nothing (401's zero-diff path handles it), but the run never fails because
the bonus stage stumbled.

## Non-goals

- No commit/push (390). The loop's output is a working tree plus a report.
- No parallel expert-style fan-out.
- No retry of the whole loop on failure — the iteration cap is the retry.
- No structural `fixable` marker in the findings contract yet (see 387; the
  dogfood decides).

## Acceptance

- Stubbed integration: two findings in → edits applied → a fake test command
  fails once → the failure text reaches the agent's next call → the loop
  converges and 401's stub receives the report.
- Deadline exhaustion mid-loop → best state + report returned; the run still
  posts `done`; the lens row lands.
- A Follow-up finding never reaches the agent (398's contract asserted
  through the loop).
- `pnpm --filter boop-runner test` + typecheck; `make -C apps/receiver test`
  (jobbuilder entry); the skill-index drift test after regen;
  `kubectl kustomize apps/k8s/overlays/pugquilt` renders.

## Effort

~300 lines including tests plus the skill file. The loop is mechanical; the
prompt's mechanical-gate wording is the part worth getting right — it is
where "mechanical only" actually lives.

## Related

- BOOP-396 / 397 / 398 / 399 — the four prerequisites
- BOOP-401 — the consumer of the report and the tree
- ste-polisher — the loop and fail-forward precedent
- BOOP-317 — the fix-credit the auto re-review depends on
