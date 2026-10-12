# BOOP-284: web-tenant — settings (repos, members, audit)

## Status

Landed with the phase-12 tenant UI wave (`641ba67`, PR #268). Exit-criterion verification: not recorded.


## Goal

The remaining tenant-admin screens: repos management, member
management, and the audit log. Closes the settings + audit
section.

## Sub-tickets

- 284a: `/t/[slug]/settings/repos`. List of onboarded repos
  with status (`provisioning`/`ready`/`stale`), last-synced
  SHA, size, LFS enabled. "Add repo" form (POSTs to
  BOOP-275g). Per-repo re-sync + remove buttons.
- 284b: `/t/[slug]/settings/members`. List of members with
  avatar, login, role, added-at, last-seen. Invite-by-login
  form. Per-member change-role + remove buttons. Block
  removing the last admin (frontend + backend check at
  BOOP-274).
- 284c: `/t/[slug]/audit`. Audit log table scoped to the
  tenant. Pulls from
  `GET /api/tenants/<id>/audit` (BOOP-274f). Filters: actor,
  action, target, time range. Row click opens a modal with
  the full event detail. Export-to-CSV button.

## Files

- `apps/web-tenant/src/app/t/[slug]/settings/repos/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/settings/members/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/audit/page.tsx`

## Exit criterion

A tenant admin adds a repo; the receiver's onboarding
controller kicks off a PVC provisioning Job; the status
transitions `provisioning → ready`. They invite a member by
GitHub login; the member signs in and lands on the home
page. They remove themselves; the UI blocks because they're
the last admin. The audit log shows every action above.

## Depends on

- BOOP-273, BOOP-274, BOOP-280, BOOP-278

## Stack slot

36.