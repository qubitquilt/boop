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

| #   | Track                              | Tickets                                                                                                                             | Parallel rule                                               |
| --- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | Evidence chain (runner + receiver) | BOOP-168, BOOP-169, BOOP-167, BOOP-80, BOOP-83, BOOP-77, BOOP-466, BOOP-469, BOOP-470, BOOP-472, BOOP-408                           | Serial inside the track; see the critical path              |
| 2   | Infra (k8s + homelab)              | BOOP-399, BOOP-397, BOOP-398, BOOP-401, then BOOP-441, BOOP-379 under the BOOP-490 umbrella                                         | Parallel-safe with tracks 1, 3, 4; serial inside            |
| 3   | Tenant console                     | BOOP-478, BOOP-482 (in flight), then BOOP-495 (re-filed from BOOP-480), BOOP-444, BOOP-427, BOOP-477                                | Parallel-safe with tracks 1, 2, 4; BOOP-495 before BOOP-444 |
| 4   | CI and docs (small)                | BOOP-487, BOOP-486, BOOP-443, BOOP-485, BOOP-442, BOOP-364, BOOP-434, BOOP-493, BOOP-494, BOOP-332                                  | Interleaves with any track; BOOP-487 first                  |
| 5   | Gated chains                       | pricing BOOP-331 to BOOP-340; harbor BOOP-458 to BOOP-466; sonar BOOP-445 to BOOP-452; live acceptance BOOP-430, BOOP-488, BOOP-174 | Dispatch only after each chain's gate lands                 |

## Critical path

The evidence chain, because everything after it measures from artifacts
and logs:

`BOOP-487 -> BOOP-168 -> BOOP-169 -> BOOP-167 -> BOOP-80 + BOOP-83 -> BOOP-466 -> BOOP-469 + BOOP-470 + BOOP-472 -> BOOP-408`

- BOOP-487 first: it makes two receiver test suites runnable at once, so it
  gates how much parallelism the rest of the plan has.
- BOOP-168 before BOOP-169's fix and BOOP-167's root cause: BOOP-167's
  own checklist says the mechanism is unresolvable until the log waterfall
  returns, and both defect investigations read the artifact trail.
- BOOP-466 before the lens tickets: it decides whether emitting more
  findings moves recall at acceptable precision, which is the premise
  BOOP-469, BOOP-470 and BOOP-472 build on.
- BOOP-408 last: a nightly delta is only a signal once the lenses stop
  emitting zero candidates.

## Chains beside the critical path

- Infra: BOOP-399 (unblock the bootstrap job) -> BOOP-397 (one erasure-coded
  pool) -> BOOP-398 (migrate and cut over) -> BOOP-401 (public endpoint on the
  new topology); then BOOP-441 and BOOP-379 under BOOP-490.
- Console: BOOP-478 and BOOP-482 finish first; then BOOP-495 (the `packages/ui`
  primitives) before BOOP-444 (one cursor feed and list idiom); then
  BOOP-427 and BOOP-477.
- Sonar: BOOP-446 (credential paths) -> BOOP-448, BOOP-449, BOOP-450 in
  parallel -> BOOP-452 (false-positive dispositions) -> BOOP-451 last, so
  the gate pins the state just reached.
- Live acceptance: BOOP-430, BOOP-488 and BOOP-174 are independent of
  everything and land whenever a maintainer-run session is available.

## Gated chains

- Pricing (BOOP-331 epic): blocked on the three answers in the
  distribution ADR (license, default install contents, billing
  exposure). Then BOOP-334 -> BOOP-335, BOOP-336, BOOP-337, BOOP-338,
  BOOP-339, BOOP-340 in parallel -> BOOP-332 -> BOOP-333 -> BOOP-340's
  billing page.
- Harbor benchmark (BOOP-458 epic): blocked on amd64 compute. BOOP-462 ->
  BOOP-461 -> BOOP-460 -> BOOP-463 and BOOP-464 -> BOOP-459. The existing
  board edges (BOOP-408 / BOOP-411, BOOP-409 / BOOP-408,
  BOOP-459 / BOOP-464, BOOP-460 / BOOP-464, BOOP-461 / BOOP-462,
  BOOP-463 / BOOP-460, BOOP-464 / BOOP-461) carry most of this chain already.

## Cross-track hazards

- BOOP-486 and BOOP-443 are the two Go/TS contract fixtures. Each is one PR
  touching both sides; never run either beside a receiver track or a
  runner track session, and never parallel with each other (BOOP-492
  wants them sharing one mechanism).
- BOOP-448 spans runner and web-tenant surfaces; schedule it after both
  tracks' in-flight work lands.
- BOOP-449 touches `chart/` only and is parallel-safe, but lands before BOOP-451.
- BOOP-493 (canary) builds on BOOP-84's live-delivery harness; BOOP-84 is on the
  critical path's tail, so BOOP-493 follows it.
- BOOP-494 (drift guard) needs the read-key decision in its own body before
  the board half can exist; the repo half has no dependency.

## Parallelism rules

1. One worktree and one session per ticket, per the orchestrator skill.
2. Same file means sequence: `apps/runner/src/lib/experts.ts` is touched
   by BOOP-80, BOOP-83, BOOP-167, BOOP-469 and BOOP-470;
   `apps/receiver/internal/webhook/` by BOOP-117, BOOP-118, BOOP-170,
   BOOP-171, BOOP-442 and BOOP-486; `packages/ui` by BOOP-495 and BOOP-427.
3. Cross-surface contracts (Job env vars, API shapes, fixtures) update
   both sides in the same commit, which is why BOOP-486 and BOOP-443 are their
   own PRs.
4. The Next column holds at most six tickets and is refilled one at a
   time in critical-path order; To Do means considered, not chosen.
5. Gated work never dispatches: no pricing ticket before the ADR
   answers, no Harbor ticket before the compute decision.

## Dependency edges

Added by this plan (the prose said so; the board did not):
BOOP-398 <- BOOP-397; BOOP-401 <- BOOP-398; BOOP-390 <- BOOP-392;
BOOP-167 <- BOOP-169; BOOP-444 <- BOOP-495; BOOP-451 <- BOOP-446,
BOOP-448, BOOP-449, BOOP-450, BOOP-452; BOOP-333 <- BOOP-332, BOOP-334;
BOOP-335, BOOP-336, BOOP-337, BOOP-338, BOOP-339, BOOP-340 <- BOOP-334.

Already on the board: the harbor chain edges listed above, the icebox
chain BOOP-51 <- BOOP-54, BOOP-52 <- BOOP-51, and the 64 loose `relates-to` edges, which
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
