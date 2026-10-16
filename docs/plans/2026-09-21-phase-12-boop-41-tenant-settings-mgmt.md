# Plan: BOOP-41 — web-tenant: settings (repos, members) + audit

Date: 2026-09-21 · Status: draft · Phase 12 · Ticket:
[BOOP-41](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/cfqbtn3y7wles1f3wbg57vq4)
(stack slot 36; depends on BOOP-30/BOOP-31 (landed), BOOP-37,
BOOP-35). Wave plans:
[279](./2026-09-21-phase-11-boop-36-admin-auth-tenants.md)
· [280](./2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md)
· [281](./2026-09-21-phase-12-boop-38-tenant-run-detail.md)
· [282](./2026-09-21-phase-12-boop-39-tenant-settings-config.md)
· [283](./2026-09-21-phase-12-boop-40-tenant-settings-infra.md)
· [285](./2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md)
· [286](./2026-09-21-phase-11-boop-43-admin-tenant-detail.md)
· [287](./2026-09-21-phase-11-boop-44-admin-platform-views.md).

## Goal (ticket, restated)

Tenant-admin management screens: repos management, member
management, and the tenant-scoped audit log. Exit
criterion: add a repo → the onboarding controller provisions
→ `provisioning → ready`; invite a member by login → they
sign in and land on home; removing the last admin is
blocked front and back; every action above shows in the
audit log.

## Current state

The audit half is API-complete: `listTenantAudit` exists
(actor, action, target_id, from, to, cursor, limit).
**Repos and members are the wave's biggest receiver gap**:

| Ticket wants                                          | Spec today                                                |
| ----------------------------------------------------- | --------------------------------------------------------- |
| tenant repo list (status, last-synced sha, size, LFS) | only admin `POST /api/admin/tenants/{id}/repos` (onboard) |
| per-repo re-sync + remove                             | none                                                      |
| members list / invite / role / remove                 | none                                                      |

The store already holds everything these need:
`tenant_repos` + onboarding state (BOOP-14's controller),
`tenant_memberships` (BOOP-11), and the GitHub client for
login→user lookup (BOOP-12's token mint path).

## Decisions

D1 — Tenant-scoped repo endpoints (admin role):

- `GET /api/tenants/{id}/repos` → rows from `tenant_repos`
  - onboarding state (`provisioning|ready`), last-synced
    SHA, size, LFS flag; `stale` derived from last-synced age
    (threshold documented).
- `POST /api/tenants/{id}/repos` → same onboarding path the
  admin endpoint uses, tenant-scoped (reuse the handler
  core, don't fork it).
- `POST /api/tenants/{id}/repos/{owner}/{repo}/resync` →
  re-run the sync step.
- `DELETE /api/tenants/{id}/repos/{owner}/{repo}` → remove
  from the allowlist + schedule the PVC/Lease cleanup the
  same way offboarding does (no immediate destructive
  k8s delete from the API path; the cleanup Job owns it).

D2 — Member endpoints (admin role):

- `GET /api/tenants/{id}/members` → membership rows +
  GitHub profile (avatar, login) joined from the cached
  profile the OAuth flow already fetches.
- `POST /api/tenants/{id}/members {login}` → resolve the
  GitHub user by login (receiver's GitHub client), upsert
  the membership (role `member`), audit `member.invite`.
- `PATCH .../members/{userId} {role}` → role change, audit
  `member.role_update`.
- `DELETE .../members/{userId}` → remove, audit
  `member.remove`, with the last-admin guard enforced in
  the store helper (count remaining admins before delete —
  fail closed).
  Spec additions for all of the above; api-drift clean.

D3 — The last-admin block is store-enforced (D2) and
mirrored in the UI (disable + tooltip when exactly one
admin remains) — the exit criterion's "frontend + backend
check".

D4 — Repos screen: list + status badge (`provisioning`
pulsing, `ready`, `stale` muted), add-repo form
(owner/name → POST), per-row resync/remove with
confirmation. Poll the list once after an add (or expose
`onboarding_state` in the response and show the
transition).

D5 — Members screen: table (avatar, login, role, added-at,
last-seen), invite-by-login form, role select, remove with
confirmation; `RoleGate`-equivalent server check: the page
renders only for admins.

D6 — Audit screen: `listTenantAudit` + filters (actor,
action, target, `<TimeRangePicker>`), row → detail modal
(full event), CSV export via the BOOP-36 `toCsv` util.
Action vocabulary: the audit target types the spec already
names (`config, feedback, rerun, install, tenant,
platform`) plus the new `member.*` / `secret.update` /
repo actions from D1/D2 and BOOP-40.

## Work plan

1. Receiver: repo endpoints (D1), member endpoints (D2)
   incl. last-admin store guard, spec additions, api-drift
   clean, tests (last-admin, invite lookup failure, stale
   derivation).
2. web-tenant: repos screen (D4).
3. Members screen (D5).
4. Audit screen (D6).
5. Verify + docs.

## Build order & commands

```
make -C apps/receiver test && make -C packages/api-client api-drift
pnpm typecheck && pnpm lint && pnpm test
pnpm --filter @boop/web-tenant dev
# manual: add repo → provisioning → ready (watch the list)
# manual: invite a member → they sign in → home renders
# manual: remove the last admin → UI blocks; API 409/422
# manual: audit shows add/invite/role/remove rows
```

## Exit criterion mapping

- Repo onboarding transition → D1 + D4 against the landed
  PVC/Lease controller (BOOP-14).
- Invite + sign-in → D2 + the landed OAuth flow (BOOP-24).
- Last-admin block → D3 (store + UI).
- Audit completeness → D6 + the audit rows written in
  D1/D2 (and BOOP-40's `secret.update` if landed before).

## Doc & CI touchpoints

- docs/receiver.md: the six new endpoints + action
  vocabulary.
- docs/operations.md: repo removal semantics (cleanup Job,
  no inline k8s deletes).
- tickets README: land BOOP-41.

## Risks / open questions

- Member profile join: if the store lacks a cached
  profile table, add `tenant_memberships.github_login /
avatar_url` columns in the same migration — decide at
  implementation against the actual schema.
- Invite-by-login for a user who has never signed in: the
  membership row exists without a session; their first
  OAuth pass lands on home (BOOP-24's gate reads the
  store, not the claim snapshot).
- Repo removal with in-flight reviews: the cleanup Job
  must wait out the Lease — reuse the offboard scheduling
  logic when it lands (BOOP-43 D2) or keep the simplest
  serialized path.

## Effort

2.5 days: receiver endpoints + tests 1d, repos screen
0.5d, members screen 0.5d, audit screen 0.25d, verify +
docs 0.25d.
