# Architecture Decision Records (ADRs)

> Directory: `docs/adrs/`
> Naming: `docs/adrs/NAMING.md`
> Template: `docs/adrs/TEMPLATE.md`

---

## What an ADR is

An ADR records a **product decision settled before any code lands** (`docs/agents/change-discipline.md` §Always-On Constraints; `docs/agents/pr-discipline.md` §Before opening; `docs/agents/ticket-discipline.md` §When a ticket exists).

Not a plan (`docs/plans/` — how to build), not a retro (`docs/retros/` — what happened), not a ticket (the GitHub board — the contract to build). The ADR is the durable record of the decision itself: what was settled, which threads and tickets it serves, what it unblocks, and what was explicitly excluded.

---

## When to create an ADR

Create (or update) an ADR when:

- A product decision gates a thread's work (e.g., `D1` — refuse vs degrade; `D3` — adjacent observations section; `329` — depth tiers).
- A competitive-analysis decision selects a mechanism that affects multiple tickets (e.g., `297` file-selection mechanism shared with `516`; `300` chunking vs `368/369` cascade strategy).
- A cross-thread dependency requires a contract not defined by any single ticket (e.g., pricing/retry cost contract linking `BOO-331` and `BOOP-373`; evidence format contract linking `BOOP-316` and `BOOP-371`).
- A decision supersedes or deprecates an earlier ADR.

Do not create an ADR for:

- A bug fix (`BOOP-519` verdict semantics — settled as bug fix; record in PR body per `pr-discipline.md`, not ADR).
- A retrospective observation (`docs/retros/`).
- A plan that describes build order (`docs/plans/`).
- A ticket that has no decision component (implementation work only).

---

## Filename — use `NAMING.md`

Every ADR filename carries domain, thread, sequence, slug, and date:

```
ADR-<category>-<thread>-<seq>-<slug>.<date>.md
```

Read `NAMING.md` for the full table. The key points:

- `category`: WORKFLOW, COMPETITIVE, RETRO, INFRA, PRICING, SECURITY, OBSERVABILITY
- `thread`: A (`BOO-296` / `BOO-331`), B (`BOOP-367`–`375`), C (`BOOP-514`–`521`)
- `seq`: 01, 02, 03... resets per `(category, thread)` pair
- `slug`: 2–4 words describing the outcome (not the task); contains observable behavior word
- `date`: `YYYY-MM-DD` of settlement

---

## Status lifecycle

- `Proposed` → `Settled` (maintainer confirms) → `Superseded` (replaced by later ADR) or `Deprecated` (reversed)
- Only `Settled` ADRs unblock code work in the execution plan (`docs/plans/`). A `Proposed` ADR blocks its associated tickets.
- Update the status line in the ADR header when changed; do not create a second ADR for the same decision unless superseding.

---

## Content — use `TEMPLATE.md`

Every ADR must contain (delete sections that add nothing):

- `Status`
- `Context` (thread, tickets served, source reference)
- `Decision` (settled call + mechanism + exclusions)
- `Affected threads and tickets` (table: thread, ticket(s), how affected)
- `Consequences` (positive + negative)
- `Open questions` (only for `Proposed`; delete for `Settled`)
- `References` (plan, session, discipline docs, board links)

---

## Migration from previous format

The previous `docs/plans/2026-10-16-decisions.md` (date-only naming, no category/thread/sequence) is superseded. Its entries map to ADR filenames:

| Previous file entry                              | ADR filename (proposed)                                      |
| ------------------------------------------------ | ------------------------------------------------------------ |
| A Wave 0 decisions (304/311/312/313/324/329/330) | `ADR-COMPETITIVE-A-01-tier-three-decisions.2026-10-16.md`    |
| C D1 — unscopable base: refuse                   | `ADR-RETRO-C-01-unscopable-base-refuse.2026-10-16.md`        |
| C D2 — static stage: mechanical                  | `ADR-RETRO-C-02-static-stage-mechanical.2026-10-16.md`       |
| C D3 — adjacent observations                     | `ADR-RETRO-C-03-adjacent-observations-section.2026-10-16.md` |
| C D4 — structured non-issues                     | `ADR-RETRO-C-04-structured-non-issues.2026-10-16.md`         |
| C D5 — verdict semantics                         | `ADR-RETRO-C-05-verdict-semantics-bugfix.2026-10-16.md`      |

The `docs/plans/2026-10-16-decisions.md` file is superseded; its content is preserved in the ADR directory via the filenames above. References in `docs/plans/2026-10-16-execution-plan-three-threads.md` (§Phase 0) should be updated to point to `docs/adrs/` filenames.

---

## References

- Template: `docs/adrs/TEMPLATE.md`
- Naming: `docs/adrs/NAMING.md`
- Planning: `docs/plans/README.md`
- Discipline: `docs/agents/change-discipline.md`, `docs/agents/pr-discipline.md`, `docs/agents/ticket-discipline.md`
- Board: [project 3 in the qubitquilt organization](https://github.com/orgs/qubitquilt/projects/3), issues in `qubitquilt/boop`. Migrated tickets keep their old Kaneo id in the board field **Kaneo**; `docs/agents/ticket-map.md` maps old ids to issues.
