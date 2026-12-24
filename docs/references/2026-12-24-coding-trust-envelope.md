# Coding trust envelope

> Settled 2026-12-24 in the #1083 decision round. This record closes
> the deliberately undecided item in
> [`2026-11-16-factory-architecture.md`](./2026-11-16-factory-architecture.md)
> §8 ("Coding trust envelope. Branch policy, approval gates, cost caps
> for N-runner fleets. Own decision round before the runner
> expansion.") and resolves, for the coding profile,
> [ADR-WORKFLOW-B-03](../adrs/ADR-WORKFLOW-B-03-runner-profiles-one-image.2026-11-16.md)
> open questions 3 and 4. It is the trust envelope ticket #1083
> requires before any coding-runner code.

## Decisions

### 1. Branch policy: default branch base, protected excluded

The coder opens its pull request against the repository's default
branch. The coder may push only to the branch the plan item declares
(`PlanItem.Branch`), and the push is refused when that branch is the
repository default branch or a protected branch. The push guard is
structural, not a promise: the refspec is built from the declared
branch and any other target is refused before git runs, following the
autofix ship path's pattern.

### 2. Approval gates: autonomous push + PR, tests hard gate

No human approval is asked before the push or the pull request. The
human gate is the merge, as it is for every other pull request. The
one hard gate inside the run is mechanical: the push is blocked until
the repository's own tests pass. A failing test run ships nothing.

### 3. Cost cap: record per plan, cap at dispatch

The coding run's cost is recorded against the plan it came from, so a
plan's spend is a stored number rather than a dashboard sum. A plan
carries a cost cap, and dispatch of further coding work for that plan
is refused once recorded cost reaches the cap.

The cap is per plan, with no global default amount anywhere: no
amount is hardcoded in code or configuration, and there is no fleet
cap beyond the sum of the per-plan caps. Each plan carries its own
cap, set at plan creation. An unset cap means record-only: coding
costs are still recorded against the plan, and no dispatch refusal
fires on cost grounds.

### 4. App ceiling and deadline: existing App, within 3300s

No GitHub App edit and no second App. The coding profile narrows its
per-Job token from the existing platform App ceiling exactly as
`review-autofix` does (`contents: write`, `pull_requests: write`,
`metadata: read`, `issues: write` scoped to the one repository); the
review profile keeps its read-only set, so a pull request the coder
opens is reviewed under the review profile with the review profile's
own token. This resolves ADR-WORKFLOW-B-03 open question 4 for the
coding profile: the write-capable permissions the profile needs are
already inside the one App's ceiling.

The coding Job deadline stays within the 3300s installation-token
TTL. No token-refresh mechanism is built for coding Jobs. This
resolves ADR-WORKFLOW-B-03 open question 3 for Phase 2 coding Jobs,
which it left open.

## Consequences for #1083

- A `coding` profile row seeded by migration, narrowed as above,
  deadline within 3300s.
- A `coding` workflow definition whose goal carries machine-checkable
  criteria, one of which is that the repository's own tests pass.
- Coder stages that take a plan item, write the change, run the
  repository's tests as a hard gate, push only to the declared
  branch, and open the pull request against the default branch.
- A durable plan-item-to-pull-request edge row, and the plan item's
  stored pull-request coordinates.
- Per-plan coding cost recording and dispatch-time cap enforcement
  at the plan's own cap, with no global default amount.

## References

- #1083 — the coding runner ticket, whose exit criterion requires
  this record.
- [`2026-11-16-factory-architecture.md`](./2026-11-16-factory-architecture.md)
  §5 (the factory flow) and §8 (the item this record settles).
- [ADR-WORKFLOW-B-03](../adrs/ADR-WORKFLOW-B-03-runner-profiles-one-image.2026-11-16.md)
  open questions 3 and 4.
