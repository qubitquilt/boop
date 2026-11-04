# BoopPr Plans

Forward-looking implementation plans for tickets on the
[Kaneo BOOP board](https://kaneo.qubitquilt.dev). A ticket
states what and why, plus the exit criterion that gates
merge. A plan states how: the current state the ticket
starts from, the design decisions and their rationale, the
build order, and the verification steps. A plan never
replaces the ticket's exit criterion — the criterion still
gates the merge, and a plan that drifts from the ticket is
the plan's bug.

Plans are written when a ticket or phase is about to be
built, not as a standing document. They are not retros
(retros live in [`../retros/`](../retros/README.md) and
describe past runs) and not tickets (tickets are the
commit-sized contract).

## File naming

`YYYY-MM-DD-phase-<N>-boop-<ticket>-<slug>.md`

- `YYYY-MM-DD` is the authoring date (UTC).
- `phase-<N>` is the phase the plan belongs to. Phases are
  local to this index; they carry no external id.
- `boop-<ticket>` is the Kaneo ticket id; a plan may cover a
  small set of tickets inside one phase.

## Index

| Date       | Phase                                                             | Tickets                                                                                                                                                                                           | Plan                                                                                                                     |
| ---------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 2026-09-21 | 10 — UI scaffold + primitives                                     | BOOP-34                                                                                                                                                                                           | [2026-09-21-phase-10-boop-34-web-scaffold.md](./2026-09-21-phase-10-boop-34-web-scaffold.md)                             |
| 2026-09-21 | 10 — UI scaffold + primitives                                     | BOOP-35                                                                                                                                                                                           | [2026-09-21-phase-10-boop-35-ui-primitives.md](./2026-09-21-phase-10-boop-35-ui-primitives.md)                           |
| 2026-09-21 | 11 — Admin UI                                                     | BOOP-36                                                                                                                                                                                           | [2026-09-21-phase-11-boop-36-admin-auth-tenants.md](./2026-09-21-phase-11-boop-36-admin-auth-tenants.md)                 |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-37                                                                                                                                                                                           | [2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md](./2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md)           |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-38                                                                                                                                                                                           | [2026-09-21-phase-12-boop-38-tenant-run-detail.md](./2026-09-21-phase-12-boop-38-tenant-run-detail.md)                   |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-39                                                                                                                                                                                           | [2026-09-21-phase-12-boop-39-tenant-settings-config.md](./2026-09-21-phase-12-boop-39-tenant-settings-config.md)         |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-40                                                                                                                                                                                           | [2026-09-21-phase-12-boop-40-tenant-settings-infra.md](./2026-09-21-phase-12-boop-40-tenant-settings-infra.md)           |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-41                                                                                                                                                                                           | [2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md](./2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md)             |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-42                                                                                                                                                                                           | [2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md](./2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md) |
| 2026-09-21 | 11 — Admin UI                                                     | BOOP-43                                                                                                                                                                                           | [2026-09-21-phase-11-boop-43-admin-tenant-detail.md](./2026-09-21-phase-11-boop-43-admin-tenant-detail.md)               |
| 2026-09-21 | 11 — Admin UI                                                     | BOOP-44                                                                                                                                                                                           | [2026-09-21-phase-11-boop-44-admin-platform-views.md](./2026-09-21-phase-11-boop-44-admin-platform-views.md)             |
| 2026-09-22 | 11+12 — landing evaluation                                        | BOOP-36–44                                                                                                                                                                                        | [2026-09-22-phase-11-12-landing-evaluation.md](./2026-09-22-phase-11-12-landing-evaluation.md)                           |
| 2026-09-22 | 13 — Remove old dashboard                                         | BOOP-45                                                                                                                                                                                           | [2026-09-22-phase-13-boop-45-remove-old-dashboard.md](./2026-09-22-phase-13-boop-45-remove-old-dashboard.md)             |
| 2026-09-22 | 14 — CLI multi-tenancy                                            | BOOP-46                                                                                                                                                                                           | [2026-09-22-phase-14-boop-46-cli-multi-tenancy.md](./2026-09-22-phase-14-boop-46-cli-multi-tenancy.md)                   |
| 2026-09-22 | 15 — Postgres everywhere                                          | BOOP-47                                                                                                                                                                                           | [2026-09-22-phase-15-boop-47-postgres.md](./2026-09-22-phase-15-boop-47-postgres.md)                                     |
| 2026-09-22 | 16 — Personas + addendum                                          | BOOP-48                                                                                                                                                                                           | [2026-09-22-phase-16-boop-48-personas.md](./2026-09-22-phase-16-boop-48-personas.md)                                     |
| 2026-09-22 | 17 — Experts + tier gating                                        | BOOP-49                                                                                                                                                                                           | [2026-09-22-phase-17-boop-49-experts.md](./2026-09-22-phase-17-boop-49-experts.md)                                       |
| 2026-10-14 | — competitive adoption (epic)                                     | BOOP-296                                                                                                                                                                                          | [2026-10-14-boop-296-competitive-adoption-plan.md](./2026-10-14-boop-296-competitive-adoption-plan.md)                   |
| 2026-10-14 | — competitive adoption, wave 1                                    | BOOP-298                                                                                                                                                                                          | [2026-10-14-boop-298-wave-1-finding-fact-base.md](./2026-10-14-boop-298-wave-1-finding-fact-base.md)                     |
| 2026-10-16 | — three threads, executive summary                                | BOOP-296, BOOP-367–375, BOOP-514–521                                                                                                                                                              | [2026-10-16-executive-plan-three-threads.md](./2026-10-16-executive-plan-three-threads.md)                               |
| 2026-10-16 | — three threads, execution plan                                   | BOOP-296, BOOP-331, BOOP-367–375, BOOP-514–521                                                                                                                                                    | [2026-10-16-execution-plan-three-threads.md](./2026-10-16-execution-plan-three-threads.md)                               |
| 2026-10-16 | — three threads, ADR decisions (replaces superseded decisions.md) | BOOP-296, BOOP-331, BOOP-514–521                                                                                                                                                                  | [docs/adrs/](../adrs/)                                                                                                   |
| 2026-10-20 | 21 — the rebrand onto shadcn                                      | BOOP-417–425                                                                                                                                                                                      | [2026-10-20-phase-21-boop-417-rebrand-shadcn.md](./2026-10-20-phase-21-boop-417-rebrand-shadcn.md)                       |
| 2026-11-04 | — backlog execution plan (whole board)                            | BOOP-77, 80, 83, 84, 117, 118, 155, 167–171, 174, 178, 296, 331–340, 364, 379, 390, 392, 397–401, 406, 408, 409, 411, 412, 427, 430, 434, 441–452, 458–466, 469, 470, 472, 473, 477, 480, 485–494 | [2026-11-04-backlog-execution.md](./2026-11-04-backlog-execution.md)                                                     |

A plan may omit the `phase-<N>` segment when it is not part of the
numbered phase sequence — the competitive and thread plans are dated,
not phased, so they omit it. The `boop-<ticket>` segment
stays when the plan serves one ticket or epic. A multi-epic plan (the
three-threads pair spans BOOP-296, BOOP-331, BOOP-367–375, and
BOOP-514–521) may instead carry a descriptive name, provided the
index row lists every ticket it covers — the ids live in the index,
where the grep-by-id join key finds them.
