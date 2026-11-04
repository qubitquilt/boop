# Execution Plan — Backlog 2026-11-04

> Date: 2026-11-04
> Type: cross-thread execution plan, following the 2026-10-16
> three-threads precedent (no phase number)
> Scope: the 92 active BOOP tickets after the 2026-11-04 board
> consolidation
> Relationship to tickets: every ticket's exit criterion still gates its
> merge. This plan orders the work, names the collisions, and records
> the dependency edges. When the board and this plan disagree, the board
> wins and this plan takes a correction commit the same day.
> Related: [2026-10-16-execution-plan-three-threads.md](./2026-10-16-execution-plan-three-threads.md)
> (predecessor, complete);
> [2026-10-27-oss-readiness.md](./2026-10-27-oss-readiness.md) (the OSS
> track's plan); the `boop-orchestrator` skill (`.opencode/skills/`) is
> the dispatch mechanism this plan assumes.

---

## Current state

92 active tickets: 68 To Do, 6 Next, 2 in progress, 2 in review, 14
Icebox. Twenty epic umbrellas carry checklists. The board's relation
graph is thin — 89 edges across 34 tickets, 64 of them loose
`relates-to`, 12 real `blocked-by` of which 9 were open and all but one
in the benchmark cluster — so the sequencing knowledge below comes from
surfaces, file collisions, and ticket prose, now recorded as edges.

## Tracks

Five tracks. Tracks 1 to 3 can run in parallel today. Track 4 is small
and interleaves anywhere. Track 5 cannot start until its gate lands.

| #   | Track                              | Tickets                                                                       | Parallel rule                                          |
| --- | ---------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------ |
| 1   | Evidence chain (runner + receiver) | 168, 169, 167, 80, 83, 77, 466, 469, 470, 472, 408                            | Serial inside the track; see the critical path         |
| 2   | Infra (k8s + homelab)              | 399, 397, 398, 401, then 441, 379 under the 490 umbrella                      | Parallel-safe with tracks 1, 3, 4; serial inside       |
| 3   | Tenant console                     | 478, 482 (in flight), then BOOP-495, 444, 427, 477                            | Parallel-safe with tracks 1, 2, 4; BOOP-495 before 444 |
| 4   | CI and docs (small)                | 487, 486, 443, 485, 442, 364, 434, 493, 494, 332                              | Interleaves with any track; 487 first                  |
| 5   | Gated chains                       | pricing 331-340; harbor 458-466; sonar 445-452; live acceptance 430, 488, 174 | Dispatch only after each chain's gate lands            |

## Critical path

The evidence chain, because everything after it measures from artifacts
and logs:

`487 -> 168 -> 169 -> 167 -> 80 + 83 -> 466 -> 469 + 470 + 472 -> 408`

- 487 first: it makes two receiver test suites runnable at once, so it
  gates how much parallelism the rest of the plan has.
- 168 before 169's fix and 167's root cause: 167's own checklist says
  the mechanism is unresolvable until the log waterfall returns, and
  both defect investigations read the artifact trail.
- 466 before the lens tickets: it decides whether emitting more
  findings moves recall at acceptable precision, which is the premise
  469, 470 and 472 build on.
- 408 last: a nightly delta is only a signal once the lenses stop
  emitting zero candidates.

## Chains beside the critical path

- Infra: 399 (unblock the bootstrap job) -> 397 (one erasure-coded
  pool) -> 398 (migrate and cut over) -> 401 (public endpoint on the
  new topology); then 441 and 379 under BOOP-490.
- Console: 478 and 482 finish first; then BOOP-495 (the `packages/ui`
  primitives) before 444 (one cursor feed and list idiom); then 427 and 477.
- Sonar: 446 (credential paths) -> 448, 449, 450 in parallel -> 452
  (false-positive dispositions) -> 451 last, so the gate pins the state
  just reached.
- Live acceptance: 430, 488 and 174 are independent of everything and
  land whenever a maintainer-run session is available.

## Gated chains

- Pricing (BOOP-331 epic): blocked on the three answers in the
  distribution ADR (license, default install contents, billing
  exposure). Then 334 -> 335, 336, 337, 338, 339, 340 in parallel ->
  332 -> 333 -> 340's billing page.
- Harbor benchmark (BOOP-458 epic): blocked on amd64 compute. 462 ->
  461 -> 460 -> 463 and 464 -> 459. The existing board edges (408-411,
  409-408, 459-464, 460-464, 461-462, 463-460, 464-461) carry most of
  this chain already.

## Cross-track hazards

- 486 and 443 are the two Go/TS contract fixtures. Each is one PR
  touching both sides; never run either beside a receiver track or a
  runner track session, and never parallel with each other (BOOP-492
  wants them sharing one mechanism).
- 448 spans runner and web-tenant surfaces; schedule it after both
  tracks' in-flight work lands.
- 449 touches `chart/` only and is parallel-safe, but lands before 451.
- 493 (canary) builds on 84's live-delivery harness; 84 is on the
  critical path's tail, so 493 follows it.
- 494 (drift guard) needs the read-key decision in its own body before
  the board half can exist; the repo half has no dependency.

## Parallelism rules

1. One worktree and one session per ticket, per the orchestrator skill.
2. Same file means sequence: `apps/runner/src/lib/experts.ts` is touched
   by 80, 83, 167, 469 and 470; `apps/receiver/internal/webhook/` by
   117, 118, 170, 171, 442 and 486; `packages/ui` by BOOP-495 and 427.
3. Cross-surface contracts (Job env vars, API shapes, fixtures) update
   both sides in the same commit, which is why 486 and 443 are their
   own PRs.
4. The Next column holds at most six tickets and is refilled one at a
   time in critical-path order; To Do means considered, not chosen.
5. Gated work never dispatches: no pricing ticket before the ADR
   answers, no Harbor ticket before the compute decision.

## Dependency edges

Added by this plan (the prose said so; the board did not):
398 <- 397; 401 <- 398; 390 <- 392; 167 <- 169; 444 <- BOOP-495;
451 <- 446, 448, 449, 450, 452; 333 <- 332, 334; 335, 336, 337, 338,
339, 340 <- 334.

Already on the board: the harbor chain edges listed above, the icebox
chain 51 <- 54, 52 <- 51, and the 64 loose `relates-to` edges, which
this plan does not promote.

## What is deliberately not scheduled

The Icebox holds 14 gated bets (the trigger-gated future list, the
Tier 2/3 adoption tickets, the Martian bench). Nothing here pulls from
it without the gate that names it. The `docs/tickets` wave epics that
were folded on 2026-11-04 are checklists inside their parents, not
separate work.

## Maintenance

This plan changes when the board changes, not on a schedule:

- After each merge: tick the epic checklist, refill Next, mark the edge
  satisfied.
- When a gate lands (an ADR answer, a compute decision): unblock the
  chain in the same commit that records the decision.
- When the board and this plan disagree: the board wins, and a
  correction commit lands the same day. A plan that drifts from the
  board is the plan's bug, per `docs/plans/README.md`.
