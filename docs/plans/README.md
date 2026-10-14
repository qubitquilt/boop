# BoopPr Plans

Forward-looking implementation plans for tickets in
[`../tickets/`](../tickets/README.md). A ticket states what
and why, plus the exit criterion that gates merge. A plan
states how: the current state the ticket starts from, the
design decisions and their rationale, the build order, and
the verification steps. A plan never replaces the ticket's
exit criterion — the criterion still gates the merge, and a
plan that drifts from the ticket is the plan's bug.

Plans are written when a ticket or phase is about to be
built, not as a standing document. They are not retros
(retros live in [`../retros/`](../retros/README.md) and
describe past runs) and not tickets (tickets are the
commit-sized contract).

## File naming

`YYYY-MM-DD-phase-<N>-boop-<ticket>-<slug>.md`

- `YYYY-MM-DD` is the authoring date (UTC).
- `phase-<N>` matches the phase numbering in the tickets
  README's phases cross-reference.
- `boop-<ticket>` is the primary ticket; a plan may cover a
  small set of tickets inside one phase.

## Index

| Date | Phase | Tickets | Plan |
|---|---|---|---|
| 2026-09-21 | 10 — UI scaffold + primitives | BOOP-277 | [2026-09-21-phase-10-boop-277-web-scaffold.md](./2026-09-21-phase-10-boop-277-web-scaffold.md) |
| 2026-09-21 | 10 — UI scaffold + primitives | BOOP-278 | [2026-09-21-phase-10-boop-278-ui-primitives.md](./2026-09-21-phase-10-boop-278-ui-primitives.md) |
| 2026-09-21 | 11 — Admin UI | BOOP-279 | [2026-09-21-phase-11-boop-279-admin-auth-tenants.md](./2026-09-21-phase-11-boop-279-admin-auth-tenants.md) |
| 2026-09-21 | 12 — Tenant UI | BOOP-280 | [2026-09-21-phase-12-boop-280-tenant-auth-home-runs.md](./2026-09-21-phase-12-boop-280-tenant-auth-home-runs.md) |
| 2026-09-21 | 12 — Tenant UI | BOOP-281 | [2026-09-21-phase-12-boop-281-tenant-run-detail.md](./2026-09-21-phase-12-boop-281-tenant-run-detail.md) |
| 2026-09-21 | 12 — Tenant UI | BOOP-282 | [2026-09-21-phase-12-boop-282-tenant-settings-config.md](./2026-09-21-phase-12-boop-282-tenant-settings-config.md) |
| 2026-09-21 | 12 — Tenant UI | BOOP-283 | [2026-09-21-phase-12-boop-283-tenant-settings-infra.md](./2026-09-21-phase-12-boop-283-tenant-settings-infra.md) |
| 2026-09-21 | 12 — Tenant UI | BOOP-284 | [2026-09-21-phase-12-boop-284-tenant-settings-mgmt.md](./2026-09-21-phase-12-boop-284-tenant-settings-mgmt.md) |
| 2026-09-21 | 12 — Tenant UI | BOOP-285 | [2026-09-21-phase-12-boop-285-tenant-reports-prs-billing.md](./2026-09-21-phase-12-boop-285-tenant-reports-prs-billing.md) |
| 2026-09-21 | 11 — Admin UI | BOOP-286 | [2026-09-21-phase-11-boop-286-admin-tenant-detail.md](./2026-09-21-phase-11-boop-286-admin-tenant-detail.md) |
| 2026-09-21 | 11 — Admin UI | BOOP-287 | [2026-09-21-phase-11-boop-287-admin-platform-views.md](./2026-09-21-phase-11-boop-287-admin-platform-views.md) |
| 2026-09-22 | 11+12 — landing evaluation | 279–287 | [2026-09-22-phase-11-12-landing-evaluation.md](./2026-09-22-phase-11-12-landing-evaluation.md) |
| 2026-09-22 | 13 — Remove old dashboard | BOOP-288 | [2026-09-22-phase-13-boop-288-remove-old-dashboard.md](./2026-09-22-phase-13-boop-288-remove-old-dashboard.md) |
| 2026-09-22 | 14 — CLI multi-tenancy | BOOP-289 | [2026-09-22-phase-14-boop-289-cli-multi-tenancy.md](./2026-09-22-phase-14-boop-289-cli-multi-tenancy.md) |
| 2026-09-22 | 15 — Postgres everywhere | BOOP-290 | [2026-09-22-phase-15-boop-290-postgres.md](./2026-09-22-phase-15-boop-290-postgres.md) |
| 2026-09-22 | 16 — Personas + addendum | BOOP-291 | [2026-09-22-phase-16-boop-291-personas.md](./2026-09-22-phase-16-boop-291-personas.md) |
| 2026-09-22 | 17 — Experts + tier gating | BOOP-292 | [2026-09-22-phase-17-boop-292-experts.md](./2026-09-22-phase-17-boop-292-experts.md) |
| 2026-10-14 | — competitive adoption (epic) | BOOP-436 | [2026-10-14-boop-436-competitive-adoption-plan.md](./2026-10-14-boop-436-competitive-adoption-plan.md) |
| 2026-10-14 | — competitive adoption, wave 1 | BOOP-438 | [2026-10-14-boop-438-wave-1-finding-fact-base.md](./2026-10-14-boop-438-wave-1-finding-fact-base.md) |
