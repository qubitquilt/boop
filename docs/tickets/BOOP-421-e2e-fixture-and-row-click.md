# BOOP-421: e2e — contract-shape the admin tenants fixture, retry the tenant row click

## Status

Landed (PR #409, `19a82b2`, 2026-10-13): the four previously-failing tests re-ran green and the full suite passed on the PR's e2e job. BOOP-428 records the backfill that added this section.


## Goal

Cure the two deterministic faults behind the e2e reds on `main`
(2026-10-13): a stale admin-tenants fixture that made React key on
`undefined` across two admin surfaces, and a tenant row-click test
with no retry for the hydration race.

## Evidence

`main`'s e2e went red at 21:14Z and 21:57Z on 2026-10-12 (three then
one failures: a React unique-key console error on admin `/runs`, and
`toHaveURL` on the BOOP-381/384 row clicks), then the 21:14 run's
rerun came back green on the identical sha and config. Failure sets
drift and identical content flips red → green — a flake, but with
two deterministic faults underneath.

## Root causes

1. **Stale fixture.** `e2e/mock-receiver.mjs` answered
   `/api/admin/tenants` with `{tenant_id, slug, display_name, plan,
   status, review_count}` — not the `AdminTenantEntry` contract
   (`{id, display_name, plan, paused, repo_count, created_at}`; the
   receiver's `PlatformTenantEntry` marshals exactly that, so
   production is correct). `RunsFilters` (admin `/runs`) keyed every
   tenant option on `t.id` = `undefined`, and `TenantsTable` (admin
   `/tenants`) every row the same — a React key warning on **every
   server render** (reproduced locally: two per `/runs` load, 100% of
   loads). The console-error tests only fail when the warning also
   reaches the browser console, which the hydration-recovery path
   does intermittently.
2. **A retry loop that could not retry.** The admin row-click test
   wrapped `click` + `toHaveURL` in `toPass({timeout: 15_000})` with
   no inner timeout, so the inherited `expect.timeout` of 10s let a
   single attempt consume the budget; the tenant spec's version had
   no retry at all. (The admin spec is already fixed on `main` by
   `f9e5e26`; this ticket carries the fixture fix and the tenant
   spec's loop.)

## Scope

- `e2e/mock-receiver.mjs`: the admin-tenants fixture now serves the
  contract shape.
- `e2e/30-tenant.spec.ts`: the BOOP-381 row click re-fires with a 2s
  inner expect in a 20s `toPass`, matching the admin suite's pattern.

## Non-goals

- No app-code change: production already served the contract shape.
- No change to the admin spec's row-click/nav fixes (`main`'s are
  newer).

## Acceptance

- Zero key warnings in the dev-server output on `/runs` and
  `/tenants` (was two per `/runs` load).
- The previously-failing tests pass: tenant row click, admin `/runs`
  console error, admin `/tenants` console error.
- The full-suite rerun on this PR's e2e job is green.

## Related

- BOOP-381 / BOOP-384 — the specs and surfaces involved.
- BOOP-421's wider investigation (flake family, traces) lives in the
  audit-wave branch's ticket, if that wave lands.
