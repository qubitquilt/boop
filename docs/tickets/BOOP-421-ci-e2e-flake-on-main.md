# BOOP-421: ci — the e2e suite flakes red on main (run-detail row clicks, admin key-prop)

## Goal

Make the e2e suite reliably green on `main` again, by root-causing
the flaky failure pair the BOOP-418 measurement pass surfaced: the
run-detail row-click navigation assertions (BOOP-381/384 specs) and
the admin `/runs` console-error capture. Fix or instrument until a
green streak is reproducible, without weakening what the tests
assert.

## Evidence (2026-10-12)

All from the Actions API; app source is identical across every run
named here — the CI wave touched workflows, Dockerfiles and k8s
manifests only, and main's movement since was digest-bot bumps.

| time (UTC) | sha | result | failures |
|---|---|---|---|
| 19:33 | `dbee8c3` | green | — |
| 20:19 | `e55a8a8` | green | — |
| 20:40 | `8ed3e5f` (397's branch tip) | green | — |
| 21:14 | `200a683` (397 merged) | **red** | 3: admin `/runs` console error (React unique-key warning); BOOP-381 row click `toHaveURL`; BOOP-384 row click `toHaveURL` |
| 21:57 | `e6c6896` | **red** | 1: the BOOP-384 row click only |

The failure set drifts between runs — a flake signature, not a
deterministic regression. Every workflow-infrastructure step
(checkout, caches, install) was green in both failed runs; the
failures are inside `Run e2e suite`.

What changed in the e2e *environment* between the last green and the
first red, without touching app code:

- **The runner ceiling went 3 → 8** (BOOP-396's manifest half, synced
  ~20:03 by the listener restart), and BOOP-397's concurrency groups
  mean a push now fires one self-hosted job per workflow, so for the
  first time the e2e job shares the cluster with up to seven
  concurrent build/checks jobs.
- The apt-cache step restored a **miss** in both the green (first
  397-code run) and the red runs — so cache state does not separate
  pass from fail.

## Suspects, in order of fit

1. **CI self-contention under the raised ceiling.** Timing-sensitive
   assertions (`toHaveURL` after a row click; a console-error
   listener that sees React warnings only when the list reaches a
   particular render state) flake under CPU contention from parallel
   jobs. Diagnostic: run e2e in isolation (manual dispatch, nothing
   else running) versus during a busy push window, and compare
   failure rates over N runs each.
2. **A real nondeterministic render path.** The React unique-key
   warning is a real defect the test exists to catch; it may fire
   only when the list renders its rows path rather than a
   loading/empty state. If isolation does not quiet it, walk the
   BOOP-384 admin `/runs` DataTable and the tenant runs index for a
   bare-array render missing `key`.
3. Playwright worker/retry configuration: whether the suite runs
   workers in parallel and whether retries mask or multiply the
   flakes — read from `playwright.config` before concluding anything
   from failure counts.

## Scope

1. Reproduce: rerun the failed runs (the first rerun's result is
   recorded below), then a small N-run series to get a failure rate
   per condition (isolated vs busy).
2. Instrument: enable Playwright `trace: on-retention`/screenshot on
   failure for the two specs, and capture the console-error body, so
   the next red is diagnosis-ready instead of log archaeology.
3. Fix per the evidence: if contention — give e2e's concurrency
   exclusivity or tune the flaky expectations' timeouts; if real —
   fix the missing `key`s and the click/hydration race in the two
   pages. Do not delete or weaken the tests.
4. Docs: the flake class and its fix recorded in the wave's section
   of `docs/tickets/README.md`.

## Non-goals

- No workflow-infrastructure changes: BOOP-397's concurrency and apt
  cache are measured good (421s vs the 509s baseline, 27 superseded
  runs cancelled).
- No re-running of the BOOP-399 workspace checks gate; that is its
  own acceptance trail.

## Acceptance

- A stated number of consecutive green e2e runs on `main` (target:
  10), or the root cause fixed and documented with the mechanism.
- The two specs produce a trace + console capture on failure, so the
  next flake is diagnosable from the artifact alone.

## Depends on

Nothing. It can run beside the BOOP-418 leftovers.

## Related

- `docs/tickets/BOOP-418-ci-wave-closeout.md` — the measurement pass
  that surfaced this; its 397 row records the finding.
- BOOP-381 / BOOP-384 — the specs and pages that fail.
- BOOP-396 / BOOP-397 — the environment changes that bracket the
  first red run.

## Measured so far

- 2026-10-12 ~22:40Z: rerun of the 21:14 failed run (`38309364232`,
  failed jobs only) — **green**, same sha (`200a683`), same
  configuration. Combined with the drifting failure sets (3 → 1
  across the two red runs), the flake reading is confirmed at the
  strongest level available short of an N-run series: identical
  content goes red → green. The suspect list stands; suspect 1 (CI
  self-contention under the raised ceiling) and suspect 2 (a real
  nondeterministic render path) are both still live, and the rerun
  kills any reading of this as a deterministic regression from the
  CI wave.
