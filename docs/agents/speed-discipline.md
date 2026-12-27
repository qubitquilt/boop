# BoopPr Speed Discipline

Speed is foundational. Tests, CI, builds, and deployments are fast,
and every piece that is not fast is flagged for review.

This is a principle, not a suggestion: a slow check is a defect the
same way a failing one is. It burns every future change's time —
every agent run, every PR, every deploy — and slow checks get
bypassed, which turns a speed problem into a coverage problem.

## Budgets — measured 2026-10-16, main-branch CI

Job times from `gh run list` / `gh run view` on recent successes
(medians; ranges in parentheses). **Job time** is the runner
executing; **run time** is created → updated and includes queueing
on the shared `boop-runner-set`. Budgets are set from job time;
queue is tracked separately below.

| Check                                         | Measured job time                                                                                                                                                                                                                                   | Budget (flag past) |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `pinact` / `sync-image-digests`               | 28–70 s                                                                                                                                                                                                                                             | 2 min              |
| `api-drift` (spec drift + redocly lint)       | 49–91 s (1.8 min median)                                                                                                                                                                                                                            | 3 min              |
| `build-cli` / `build-runner` test             | 48 s–1 m43 s                                                                                                                                                                                                                                        | 5 min              |
| `build-web-*` checks + image                  | 33–58 s per job                                                                                                                                                                                                                                     | 5 min              |
| `docs-format`                                 | seconds (new)                                                                                                                                                                                                                                       | 2 min              |
| `ci-runner-guard`                             | seconds (new, BOOP-378)                                                                                                                                                                                                                             | 2 min              |
| `e2e` CodeceptJS (79 scenarios)               | 2 m44 s (job, 2026-10-17)                                                                                                                                                                                                                           | 10 min             |
| `a11y-gate` (BOOP-544)                        | 6 m11 s job, 4 m45 s gate step (2026-12-27, run 52141271644); 2 m23 s job / 58 s gate step post-fix (PR #1606 run 52148003676)                                                                                                                      | 5 min              |
| `build-receiver` / `build-runner` image build | 1 m02 s / 2 m53 s                                                                                                                                                                                                                                   | 10 min             |
| `make -C apps/receiver test` (the test job)   | 2 m10 s–2 m39 s over repeated runs (2026-11-05, `boop-pg-runner-set`, BOOP-497); the `go test` step is a stable 93–96 s of that, the rest checkout + toolchain restore. Before it: 9 m48 s same day, 6 m55 s (2026-10-17), 12 m17 s–14 m41 s hosted | 10 min             |
| `sonarqube` (coverage jobs + scan)            | not yet measured (added 2026-10-29; the receiver suite was its long pole at ~7 min, ~1 m 20 s locally after BOOP-497; jobs run in parallel)                                                                                                         | 15 min             |

Run-level wall clock (what a pusher waits for): e2e run median
**10 min** against a ~3 min job, worst **57 min**; api-drift
worst 21 min against a ~1 min job. The gap is queue time —
[BOOP-377](https://kaneo.qubitquilt.dev).

Local checks, from the owning READMEs and docs (not CI-timed):
targeted `go test -run` seconds; a runner Node package suite
minutes; `pnpm typecheck` / `pnpm lint` tens of seconds; the
receiver suite locally ~1 m 20 s against Postgres since BOOP-497
(8 m 16 s before it).

Budgets are orders of magnitude with a recorded baseline. The rule
is the trend: re-measure when adding work to a check, and flag
growth, not absolute perfection.

## The flagging rule

When a check, build, or deploy crosses its budget:

1. **File a ticket.** Priority `high` if it gates every PR (CI,
   the receiver suite); `medium` otherwise. Label or title
   starting `speed —`.
2. **Record the number.** The ticket's Source cites where the
   time goes, not a feeling: the workflow's timing view, the
   suite's own output, the ArgoCD sync duration.
3. **Add a mitigation note while it stands.** The owning doc
   says what to do _instead_ while it is slow — the receiver
   suite already carries its mitigation (run targeted
   `go test -run` while iterating, the full suite before
   pushing; see [apps/receiver/README.md](../../apps/receiver/README.md)).
4. **Close it with a number.** The exit criterion names the new
   wall clock, so the budget is honest again.

A known violation with a ticket, a mitigation, and a baseline is
in compliance. A silent slow spot is not.

## Known violations (flagged) and accepted capacity

Flagged violations (ticket + mitigation): the `a11y-gate` bullet below (#1605) — budget met on its PR run, stays open until the first main-branch run with the fix is measured.

- **The receiver test job regrew past its old baseline (BOOP-497).**
  Measured 9 m48 s on 2026-11-05, 2 m53 s over the 6 m55 s recorded
  on 2026-10-17 (BOOP-376). The cause was structural: every
  store-backed test replayed the whole migration chain in a new
  schema, and the migrations' advisory lock is database-wide, so
  store, webhook, and auth migrations serialized against each other.
  The fix is a template database cloned per test: locally the suite
  went 8 m16 s → 1 m18 s, and the CI job 9 m48 s → 2 m10 s–2 m39 s
  over repeated runs, with the `go test` step a stable 93–96 s each time.
  What remains against the 2 m31 s parity figure with `build-runner`
  is checkout and toolchain restore, which every job pays; the
  remaining lever is a broader `t.Parallel()` pass over the webhook
  tests (its 90 s is the critical path), and that is its own change
  with its own measurement.
- **The a11y-gate had no recorded baseline and ran 6 m11 s (found 2026-12-27).** The state checker re-measured the same four gradient-backed avatars in every one of its 214 audits (856 pairs of full-viewport screenshots, ~215 s of the 251 s section). The fix caches a resting measurement by style signature and re-measures only on a style change: locally one harness page went 174 s → 33 s with byte-identical checker output, and the full gate passes in 85 s. Budget is 5 min in the table above, met on the PR run: 2 m23 s job against the 6 m11 s baseline. Remaining levers, deliberately not in the same change: clipped screenshots in the focus checker, a filtered workspace install, and dropping the web-app trigger paths the gate never reads.
- **The receiver suite cleared its budget on 2026-10-17 (BOOP-376).**
  `build-receiver`'s test job moved off GitHub-hosted runners onto
  `boop-pg-runner-set` and measured 6 m55 s on PR #551, against
  12 m17 s–14 m41 s hosted. The number stays in the table above so a
  future regression has a baseline to beat.

### Accepted capacity (recorded numbers, no in-repo mitigation)

- **CI queue time dominates run wall clock (BOOP-377).** Residual queue is accepted with recorded numbers — the fix (scale the `boop-runner-set` in `homelab-infra`) is not covered by this repo's workflows. Measured 2026-10-16: `e2e` job ~3–4 min, run median 10.0 min, worst 57.2 min; `api-drift` job ~1 min, worst 21 min; `build-receiver` test job 12 m17 s–14 m41 s. See [BOOP-377](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/m67g0x3qe1j5a9hchbxauvj0) and `docs/secrets.md` §CI cache server (`apps/dev-tools/github-runner/overlays/pugquilt/*-runner-scale-set.yaml`). Distinct from BOOP-347 (cache bytes, not concurrency).

## Where speed is decided

- **In the diff, not after it.** A change that adds a new suite
  entry, a new workflow, a new build stage, or a new image layer
  states its cost in the PR (the template's What changed / Notes
  for review). A test that will take minutes on every future PR
  is a review finding.
- **Caching is a budget item, not a nicety.** The CI cache
  server, the pnpm-store and Playwright caches, and the
  digest-pinned images exist because a cold path is the slow
  path. A new dependency or tool that cannot use them carries
  its cost explicitly.
- **Scheduled work pays the slow paths so PRs do not.** The
  nightly `image-pin-check` reuses hot caches and proves the
  committed pins stay servable, so PR-time builds pay for neither.
- **Timeouts are the backstop, not the mechanism.** Every
  workflow carries `timeout-minutes`; a timeout firing is a
  failure of the budget, and the timeout hit is a flag, not a
  pass.

## Scope

Everything a change touches, at every size: one test file, one
suite, one workflow, one image, one rollout. There is no size
below which slow is fine — "it's only the nightly" is a cost
paid every night forever.
