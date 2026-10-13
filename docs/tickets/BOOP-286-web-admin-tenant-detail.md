# BOOP-286: web-admin — tenant detail

## Status

Landed with the phase-11 admin UI wave (`43d5da9`, PR #267); the wave's end-to-end checks are recorded in the README status bullet. Per-ticket exit-criterion verification: not recorded.


## Goal

The `/tenants/[id]` page on the admin UI. The operator's deep
view into a single tenant — tabs for overview, config, secrets,
repos, members, billing, runs, reports, audit, danger zone.

## Sub-tickets

- 286a: overview tab. KPI cards + recent activity feed.
- 286b: config tab. Renders the same `<ConfigForm>` shapes as
  the tenant settings, with a "platform override" badge when
  the admin's value differs from the tenant's. PATCH through
  the admin API (`/api/admin/tenants/<id>/config/<field>`,
  BOOP-275f).
- 286c: secrets + repos + members + billing + runs + reports
  + audit tabs. Read-only where the tenant UI is read-write;
  write actions go through the admin API which gates on
  `platform_admin`.
- 286d: danger zone. Pause / resume / offboard buttons with
  confirmation modals. Offboard schedules a PVC cleanup Job
  and removes the `IngressRoute` CR (BOOP-240c).

## Files

- `apps/web-admin/src/app/tenants/[id]/page.tsx`
- `apps/web-admin/src/app/tenants/[id]/overview-tab.tsx`
- `apps/web-admin/src/app/tenants/[id]/config-tab.tsx`
- `apps/web-admin/src/app/tenants/[id]/secrets-tab.tsx`
- `apps/web-admin/src/app/tenants/[id]/repos-tab.tsx`
- `apps/web-admin/src/app/tenants/[id]/members-tab.tsx`
- `apps/web-admin/src/app/tenants/[id]/billing-tab.tsx`
- `apps/web-admin/src/app/tenants/[id]/runs-tab.tsx`
- `apps/web-admin/src/app/tenants/[id]/reports-tab.tsx`
- `apps/web-admin/src/app/tenants/[id]/audit-tab.tsx`
- `apps/web-admin/src/app/tenants/[id]/danger-zone.tsx`
- `packages/api-client/src/admin-tenant.ts` (new)

## Exit criterion

A platform admin clicks a tenant in the list; lands on
`/tenants/[id]`; every tab renders; the danger zone can
pause the tenant and the receiver starts rejecting webhooks
with `rate_limited`. An admin-side config override writes a
distinct `admin.config.<field>.override` audit row.

## Depends on

- BOOP-279, BOOP-278, BOOP-275

## Stack slot

38.