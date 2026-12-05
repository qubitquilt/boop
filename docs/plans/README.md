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

<!-- prettier-ignore -->
| Date       | Phase                                                             | Tickets                                                                                                                                                                                      | Plan                                                                                                                     |
| ---------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 2026-09-21 | 10 — UI scaffold + primitives                                     | BOOP-34                                                                                                                                                                                      | [2026-09-21-phase-10-boop-34-web-scaffold.md](./2026-09-21-phase-10-boop-34-web-scaffold.md)                             |
| 2026-09-21 | 10 — UI scaffold + primitives                                     | BOOP-35                                                                                                                                                                                      | [2026-09-21-phase-10-boop-35-ui-primitives.md](./2026-09-21-phase-10-boop-35-ui-primitives.md)                           |
| 2026-09-21 | 11 — Admin UI                                                     | BOOP-36                                                                                                                                                                                      | [2026-09-21-phase-11-boop-36-admin-auth-tenants.md](./2026-09-21-phase-11-boop-36-admin-auth-tenants.md)                 |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-37                                                                                                                                                                                      | [2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md](./2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md)           |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-38                                                                                                                                                                                      | [2026-09-21-phase-12-boop-38-tenant-run-detail.md](./2026-09-21-phase-12-boop-38-tenant-run-detail.md)                   |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-39                                                                                                                                                                                      | [2026-09-21-phase-12-boop-39-tenant-settings-config.md](./2026-09-21-phase-12-boop-39-tenant-settings-config.md)         |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-40                                                                                                                                                                                      | [2026-09-21-phase-12-boop-40-tenant-settings-infra.md](./2026-09-21-phase-12-boop-40-tenant-settings-infra.md)           |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-41                                                                                                                                                                                      | [2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md](./2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md)             |
| 2026-09-21 | 12 — Tenant UI                                                    | BOOP-42                                                                                                                                                                                      | [2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md](./2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md) |
| 2026-09-21 | 11 — Admin UI                                                     | BOOP-43                                                                                                                                                                                      | [2026-09-21-phase-11-boop-43-admin-tenant-detail.md](./2026-09-21-phase-11-boop-43-admin-tenant-detail.md)               |
| 2026-09-21 | 11 — Admin UI                                                     | BOOP-44                                                                                                                                                                                      | [2026-09-21-phase-11-boop-44-admin-platform-views.md](./2026-09-21-phase-11-boop-44-admin-platform-views.md)             |
| 2026-09-22 | 11+12 — landing evaluation                                        | BOOP-36–44                                                                                                                                                                                   | [2026-09-22-phase-11-12-landing-evaluation.md](./2026-09-22-phase-11-12-landing-evaluation.md)                           |
| 2026-09-22 | 13 — Remove old dashboard                                         | BOOP-45                                                                                                                                                                                      | [2026-09-22-phase-13-boop-45-remove-old-dashboard.md](./2026-09-22-phase-13-boop-45-remove-old-dashboard.md)             |
| 2026-09-22 | 14 — CLI multi-tenancy                                            | BOOP-46                                                                                                                                                                                      | [2026-09-22-phase-14-boop-46-cli-multi-tenancy.md](./2026-09-22-phase-14-boop-46-cli-multi-tenancy.md)                   |
| 2026-09-22 | 15 — Postgres everywhere                                          | BOOP-47                                                                                                                                                                                      | [2026-09-22-phase-15-boop-47-postgres.md](./2026-09-22-phase-15-boop-47-postgres.md)                                     |
| 2026-09-22 | 16 — Personas + addendum                                          | BOOP-48                                                                                                                                                                                      | [2026-09-22-phase-16-boop-48-personas.md](./2026-09-22-phase-16-boop-48-personas.md)                                     |
| 2026-09-22 | 17 — Experts + tier gating                                        | BOOP-49                                                                                                                                                                                      | [2026-09-22-phase-17-boop-49-experts.md](./2026-09-22-phase-17-boop-49-experts.md)                                       |
| 2026-10-14 | — competitive adoption (epic)                                     | BOOP-296                                                                                                                                                                                     | [2026-10-14-boop-296-competitive-adoption-plan.md](./2026-10-14-boop-296-competitive-adoption-plan.md)                   |
| 2026-10-14 | — competitive adoption, wave 1                                    | BOOP-298                                                                                                                                                                                     | [2026-10-14-boop-298-wave-1-finding-fact-base.md](./2026-10-14-boop-298-wave-1-finding-fact-base.md)                     |
| 2026-10-16 | — three threads, executive summary                                | BOOP-296, BOOP-367–375, BOOP-514–521                                                                                                                                                         | [2026-10-16-executive-plan-three-threads.md](./2026-10-16-executive-plan-three-threads.md)                               |
| 2026-10-16 | — three threads, execution plan                                   | BOOP-296, BOOP-331, BOOP-367–375, BOOP-514–521                                                                                                                                               | [2026-10-16-execution-plan-three-threads.md](./2026-10-16-execution-plan-three-threads.md)                               |
| 2026-10-16 | — three threads, ADR decisions (replaces superseded decisions.md) | BOOP-296, BOOP-331, BOOP-514–521                                                                                                                                                             | [docs/adrs/](../adrs/)                                                                                                   |
| 2026-10-20 | 21 — the rebrand onto shadcn                                      | BOOP-417–425                                                                                                                                                                                 | [2026-10-20-phase-21-boop-417-rebrand-shadcn.md](./2026-10-20-phase-21-boop-417-rebrand-shadcn.md)                       |
| 2026-11-04 | — backlog execution plan (whole board) | BOOP-77, BOOP-80, BOOP-83, BOOP-84, BOOP-117, BOOP-118, BOOP-155, BOOP-167, BOOP-168, BOOP-169, BOOP-170, BOOP-171, BOOP-174, BOOP-178, BOOP-296, BOOP-331, BOOP-332, BOOP-333, BOOP-334, BOOP-335, BOOP-336, BOOP-337, BOOP-338, BOOP-339, BOOP-340, BOOP-364, BOOP-379, BOOP-390, BOOP-392, BOOP-397, BOOP-398, BOOP-399, BOOP-400, BOOP-401, BOOP-406, BOOP-408, BOOP-409, BOOP-411, BOOP-412, BOOP-427, BOOP-430, BOOP-434, BOOP-441, BOOP-442, BOOP-443, BOOP-444, BOOP-445, BOOP-446, BOOP-447, BOOP-448, BOOP-449, BOOP-450, BOOP-451, BOOP-452, BOOP-458, BOOP-459, BOOP-460, BOOP-461, BOOP-462, BOOP-463, BOOP-464, BOOP-465, BOOP-466, BOOP-469, BOOP-470, BOOP-472, BOOP-473, BOOP-477, BOOP-485, BOOP-486, BOOP-487, BOOP-488, BOOP-489, BOOP-490, BOOP-491, BOOP-492, BOOP-493, BOOP-494, BOOP-495 | [2026-11-04-backlog-execution.md](./2026-11-04-backlog-execution.md) |

| 2026-11-16 | — the factory: durable substrate, console, and runners (execution plan) | BOOP-520, BOOP-521, BOOP-522, BOOP-523, BOOP-524, BOOP-525, BOOP-526, BOOP-527, BOOP-528, BOOP-529, BOOP-530, BOOP-531, BOOP-532, BOOP-533, BOOP-534, BOOP-535, BOOP-536, BOOP-537, BOOP-538, BOOP-539, BOOP-540, BOOP-541, BOOP-542, BOOP-543, BOOP-544, BOOP-545, BOOP-546, BOOP-547, BOOP-548, BOOP-549, BOOP-550, BOOP-551, BOOP-552, BOOP-553, BOOP-554, BOOP-555, BOOP-556, BOOP-557, BOOP-558, BOOP-559, BOOP-560, BOOP-561, BOOP-562, BOOP-563, BOOP-564, BOOP-565, BOOP-566, BOOP-567, BOOP-568, BOOP-569, BOOP-570, BOOP-571, BOOP-572, BOOP-573, BOOP-574, BOOP-575 | [2026-11-16-factory-orchestration-execution-plan.md](./2026-11-16-factory-orchestration-execution-plan.md) |

| 2026-12-03 | — contract-centered review: a plan, then packets | #1368 (epic), #1369, #1370, #1371, #1372, #1373, #1374, #1375, #1376, #1377, #1378, #1379, #1380 | [2026-12-03-contract-centered-review.md](./2026-12-03-contract-centered-review.md) |
A plan may omit the `phase-<N>` segment when it is not part of the
numbered phase sequence — the competitive and thread plans are dated,
not phased, so they omit it. The `boop-<ticket>` segment
stays when the plan serves one ticket or epic. A multi-epic plan (the
three-threads pair spans BOOP-296, BOOP-331, BOOP-367–375, and
BOOP-514–521) may instead carry a descriptive name, provided the
index row lists every ticket it covers — the ids live in the index,
where the grep-by-id join key finds them.
