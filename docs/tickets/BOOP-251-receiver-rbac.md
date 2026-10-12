# BOOP-251: receiver — RBAC middleware on /api/tenants/*

## Status

Landed (`72dde2a`) with the RBAC wave. Exit-criterion verification: not recorded.


## Goal

Every `/api/tenants/<id>/*` endpoint enforces role-based access
based on the session JWT claims (BOOP-250). `admin` and
`member` see the tenant; only `admin` mutates it.
`/api/admin/*` requires a separate `platform_admin` claim.

## Sub-tickets

- 251a: add `RequireTenantRole(role)` middleware in
  `apps/receiver/internal/auth/middleware.go`. Reads the JWT
  claims from context (BOOP-250d), looks up the user's role in
  the requested tenant (`<id>` from the URL path), and rejects
  with 403 if absent or insufficient. The membership lookup is
  cached for 60s in an in-memory LRU keyed by
  `(user_id, tenant_id)` to keep `/api/me` cheap.
- 251b: apply the middleware to every
  `/api/tenants/<id>/*` route. Map endpoints to roles per the
  RBAC matrix:

  | Endpoint                                        | Role   |
  |-------------------------------------------------|--------|
  | `GET /api/tenants/<id>`                       | `member` |
  | `GET /api/tenants/<id>/runs`, `/prs`, `/reports` | `member` |
  | `POST /api/tenants/<id>/runs/<rid>/feedback`    | `member` |
  | `POST /api/tenants/<id>/prs/.../review`         | `member` |
  | `GET /api/tenants/<id>/config`                  | `member` |
  | `PATCH /api/tenants/<id>/config/<field>`         | `admin`  |
  | `POST /api/tenants/<id>/members`                | `admin`  |
  | `PATCH /api/tenants/<id>/members/<uid>`         | `admin`  |
  | `DELETE /api/tenants/<id>/members/<uid>`        | `admin`  |
  | `POST /api/tenants/<id>/repos`                  | `admin`  |
  | `GET /api/tenants/<id>/audit`                   | `member` |

  Landed delta (2026-09-17 review): repos provisioning did not
  ship on this matrix — it lives at
  `POST /api/admin/tenants/<id>/repos`, gated in-handler by the
  per-Job HMAC token (BOOP-214e as landed), not by a tenant role.
  Unifying it onto `RequirePlatformAdmin` (or moving it out of
  `/api/admin/`) was tracked in BOOP-325 and is now final:
  the route sits under
  `RequireSession(RequirePlatformAdmin(...))` in main.go
  (the whole `/api/admin/` prefix enforces one auth model),
  and the init Job's completion callback keeps its per-Job
  token at `/api/internal/onboarding/.../complete`.

- 251c: `GET /api/me` returns the JWT claims with no tenant
  filter (already requires `RequireSession`).
- 251d: for `/api/admin/*` paths, add `RequirePlatformAdmin`
  in the same middleware file. The `platform_admin` claim is
  issued by the receiver config: a comma-separated list of
  GitHub user ids in `BOOP_PLATFORM_ADMIN_IDS`. Platform
  admins get the claim on JWT mint (BOOP-250b reads the env
  var and stamps the claim).

## Files

- `apps/receiver/internal/auth/middleware.go`
- `apps/receiver/internal/webhook/handler.go` (route
  registration)
- `apps/receiver/cmd/receiver/main.go` (config for
  `BOOP_PLATFORM_ADMIN_IDS`)
- `apps/receiver/internal/auth/middleware_test.go` (new;
  covers each row of the RBAC matrix)

## Exit criterion

A tenant member can `GET /api/tenants/acme/runs` (their
tenant). The same member gets 403 on
`PATCH /api/tenants/acme/config/persona`. A non-member gets
403 on every `/api/tenants/acme/*` endpoint. A user not in any
tenant gets 200 on `/api/me` (empty `tenants` array) and 403
on every `/api/tenants/*` path. A user in `BOOP_PLATFORM_ADMIN_IDS`
gets 200 on `/api/admin/metrics`; everyone else gets 403.

## Depends on

- BOOP-250

## Stack slot

20.