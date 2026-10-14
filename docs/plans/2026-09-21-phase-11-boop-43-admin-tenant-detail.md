# Plan: BOOP-43 — web-admin: tenant detail

Date: 2026-09-21 · Status: draft · Phase 11 · Ticket:
[BOOP-43](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/njqpykwcdpep14qysqntwnnl)
(stack slot 38; depends on BOOP-36, BOOP-35, BOOP-32
(landed)). Wave plans:
[279](./2026-09-21-phase-11-boop-36-admin-auth-tenants.md)
· [280](./2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md)
· [281](./2026-09-21-phase-12-boop-38-tenant-run-detail.md)
· [282](./2026-09-21-phase-12-boop-39-tenant-settings-config.md)
· [283](./2026-09-21-phase-12-boop-40-tenant-settings-infra.md)
· [284](./2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md)
· [285](./2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md)
· [287](./2026-09-21-phase-11-boop-44-admin-platform-views.md).

## Goal (ticket, restated)

The `/tenants/[id]` operator deep view: tabs for overview,
config, secrets, repos, members, billing, runs, reports,
audit, and the danger zone. Exit criterion: every tab
renders; the danger zone can pause the tenant and the
receiver starts rejecting webhooks with `rate_limited`; an
admin config override writes a distinct
`admin.config.<field>.override` audit row.

## Current state

- Admin API is landed (BOOP-32): `getAdminTenantConfig`,
  `patchAdminTenantConfigField` (`AdminOverrideRequest`
  with required `override_reason`), `pauseTenant`,
  `resumeTenant`, `onboardTenantRepo`. Tenant-scope reads
  (runs, reports, audit, artifacts, feedback) are
  member-gated tenant endpoints — the admin session has no
  tenant membership, so those tabs cannot reuse them as-is.
- `BOOP-36`'s `admin.ts` already wraps the admin
  operations; this ticket adds `packages/api-client/src/admin-tenant.ts`
  (per the ticket's file list).
- `pauseTenant` semantics: verify at implementation that
  the paused flag actually gates the webhook path with the
  `rate_limited`-class ack — if the flag is only consulted
  by `submitJob`, wire the webhook-path check in this
  ticket (small receiver change, load-bearing for the exit
  criterion).
- The `admin.config.<field>.override` audit action: verify
  it landed with BOOP-32; add it if the landed action
  string differs.

## Decisions

D1 — Offboard endpoint (new, receiver): `DELETE
/api/admin/tenants/{id}` → schedules the PVC cleanup Job +
removes the `IngressRoute` CR (reusing the BOOP-14/BOOP-22
controller paths), marks the tenant offboarding in the
store, audits `tenant.offboard`. The danger zone's offboard
button requires typing the tenant's display name (client
confirmation) + a receiver-side second confirmation via
the modal. Spec addition, api-drift clean.

D2 — Pause/resume exist (spec); the danger zone uses them
directly with confirmation modals. Exit criterion's
webhook rejection: D-verify or wire the webhook-path check
(above).

D3 — Tenant-scope tabs read through the admin's eyes two
ways:
- Where a tenant-shape read exists admin-side (config,
  billing, repos via `onboardTenantRepo`'s listing gap,
  members) use `admin-tenant.ts` wrappers; add a `GET
  /api/admin/tenants/{id}/repos` + `GET
  /api/admin/tenants/{id}/members` admin mirror of
  BOOP-41's tenant endpoints (same handlers, admin gate)
  rather than teaching the session middleware to impersonate
  tenants.
- Runs / reports / audit reuse the tenant endpoint shapes
  through new admin wrappers only if the receiver adds
  admin mirrors; otherwise the tabs render the
  BOOP-41/BOOP-42 components fed by the admin-mirror
  endpoints added here (small, same handlers).

D4 — Config tab renders the same `<ConfigForm>` shapes as
BOOP-39/BOOP-40 (shared form components by importing the
tenant app's screen modules is not possible across apps —
extract the three config forms into `packages/ui` as
`PersonaForm`, `ModelsForm`, `SkillsForm` when BOOP-39
lands, so both apps consume them; if BOOP-39 landed them
app-local, lift them into `packages/ui` in this ticket).
The "platform override" badge renders when the admin value
differs from the tenant's own value (fetch both, diff
client-side). PATCH goes through `patchAdminTenantConfigField`
with `override_reason` (the form's reason-required mode
from BOOP-35 278d).

D5 — Overview tab: KPI cards (tenant KPIs through the
admin mirror or `getTenantSummary` + `TenantKpi`) + recent
activity (runs list mirror).

D6 — Danger zone is the only write surface beyond config:
pause / resume / offboard. Everything else read-only per
the ticket ("read-only where the tenant UI is read-write").

## Work plan

1. Receiver: verify pause gates the webhook path (wire if
   not), verify the override audit action string, add the
   admin mirrors (repos, members, runs, reports, audit,
   kpis) + `DELETE /api/admin/tenants/{id}` (D1), spec
   additions, api-drift clean.
2. Lift/lateral the config forms into `packages/ui` (D4).
3. `admin-tenant.ts` wrappers.
4. Tab shell + overview (D5).
5. Config tab (D4).
6. Read-only tabs: secrets (fingerprints via an admin
   secrets mirror), repos, members, billing, runs,
   reports, audit (D3).
7. Danger zone (D1/D2).
8. Verify + docs.

## Build order & commands

```
make -C apps/receiver test && make -C packages/api-client api-drift
pnpm typecheck && pnpm lint && pnpm test
pnpm --filter @boop/web-admin dev
# manual: every tab renders on the homelab tenant
# manual: pause → webhook POST to /webhook/<slug> → rate_limited ack
# manual: config override → audit row admin.config.<field>.override
# manual: offboard → cleanup Job scheduled + IngressRoute gone
```

## Exit criterion mapping

- All tabs render → tabs 4–7.
- Pause → webhook `rate_limited` → D2 verification/wiring.
- Override audit row → D4 + the receiver's audit action.

## Doc & CI touchpoints

- docs/receiver.md: admin mirrors + offboard + the pause
  webhook-path note.
- docs/operations.md: offboarding runbook (what the
  cleanup Job deletes, Lease wait-out).
- tickets README: land BOOP-43.

## Risks / open questions

- Admin mirrors multiply endpoints; keep them thin
  (same handlers, different gate) so BOOP-47's Postgres
  move touches one code path.
- Offboard with in-flight runs: the cleanup Job waits out
  the Lease (same note as BOOP-41 repo removal).
- The override diff needs the tenant's own value — one
  extra config fetch per render; cache server-side per
  request.

## Effort

2 days: receiver mirrors + offboard 0.75d, forms lift +
config tab 0.5d, read-only tabs 0.5d, danger zone + verify
0.25d.
