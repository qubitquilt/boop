# ADR-RETRO-C-03 — Proximity-aware tiering: "Adjacent observations" section

> Status: `Settled`
> Thread: C (`BOOP-514`–`521`)
> Source: `docs/plans/2026-10-16-decisions.md` (C — D3); `docs/plans/booppr-retro-tickets.md` (T7 / `521`); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Overlaps A↔B — 329 vs 371; §Phase 4)

---

## Context

In the retro (`#25551`), two on-target findings (`O1`, `O2`) were tiered as `Optional` while off-target findings (`F1`, `F2`) were tiered as `follow-up`, described as the "ticket-worthy ones." The tiering mechanism did not use the authoritative changed-file set (`T1` / `516`); it used a heuristic that did not distinguish in-diff from out-of-scope findings. The result: the most relevant finding was buried in an unanchored bucket (`T2` / `517`), while less relevant findings were promoted to `follow-up`.

---

## Decision

Findings whose path is outside `changedFiles` (the authoritative PR scope from `T1`) cannot carry a PR tier. They are rendered under a new narrator section: **"Adjacent observations"** (not `follow-up`, not `Optional`, not a tier). The bucket is tied to `T1` `changedFiles`, not a heuristic.

**Includes:** `summary_reconcile.ts` section handling (`docs/runner.md` reference: `Non-Issues` / `does well` precedent, line ~54); `docs/agents/change-discipline.md` validation (`summary_reconcile.test.ts`, `openrouter.test.ts`); `docs/references/2026-10-16-dependency-links.md` Link 7 links to `A 329` depth tiers.

**Excludes:** Changing the `follow-up` tier name; changing tier names (`Base`/`Plus`/`Apex`); removing tiering entirely.

---

## Affected threads and tickets

| Thread | Ticket(s)                      | How this affects it                                                                                                                     |
| ------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| C      | `BOOP-521` (T7)                | Defines `Adjacent observations` section; requires `T1` (`516`) mechanism complete                                                       |
| A      | `BOOP-329` (depth tiers)       | Tier mapping (`Base`/`Plus`/`Apex`) must reference `Adjacent observations` section; depth selection does not tier out-of-scope findings |
| B      | `BOOP-372` (observable entity) | Observable artifacts include `Adjacent observations` as a separate section; telemetry for adjacent observations tracked separately      |

---

## Consequences

### Positive

- Tiering correlates with relevance again: on-target findings get PR tiers; out-of-scope findings get a clearly labeled non-tier section.
- `B 372` observable model has a clean separation: stage-scoped artifacts = tiered findings; adjacent observations = separate artifact section.

### Negative / Trade-offs

- The narrator prompt (`summary_reconcile.ts`) changes; existing review-output tests must be updated (`summary_reconcile.test.ts`).
- `A 329` tier mapping must be updated to exclude out-of-scope findings from tier assignment; requires coordination with `A 329` build.

---

## References

- Source: `docs/plans/2026-10-16-decisions.md` (C — D3); `docs/plans/booppr-retro-tickets.md` (T7); `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Overlaps A↔C — 521; §Phase 4 step 19)
- Dependency link: `docs/references/2026-10-16-dependency-links.md` (Link 7 — `A 329`↔`B 371`↔`C 521` tiering link)
