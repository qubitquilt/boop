# BOOP-211: store — tenant_memberships + dashboard_tokens schema

## Status

Landed with the tenant-foundation wave (`fe55231`, PR #230). Exit-criterion verification: not recorded.


## Goal

Add the user-membership table and the per-tenant dashboard-token
table. The membership table drives RBAC (BOOP-251); the token
table replaces the legacy shared `RUNNER_TOKEN` for dashboard
access (BOOP-213).

## Sub-tickets

- 211a: add the `tenant_memberships` migration. Columns:
  - `tenant_id text not null references tenants(id)`.
  - `user_id bigint not null` — GitHub user id.
  - `role text not null` — one of `admin`, `member`.
  - `github_login text not null`,
    `avatar_url text`.
  - `created_at timestamptz not null default now()`,
    `last_seen_at timestamptz`.
  - Composite primary key `(tenant_id, user_id)`.
  - Index on `user_id` so
    `ListMemberships(userID)` is cheap.
- 211b: add the `tenant_dashboard_tokens` migration. Columns:
  - `tenant_id text not null references tenants(id)`.
  - `token_hash bytea not null` — SHA-256 of the raw token.
  - `label text not null` — e.g. `oncall-laptop`.
  - `created_at timestamptz not null default now()`,
    `last_used_at timestamptz`.
  - Composite primary key `(tenant_id, token_hash)`.
  - Index on `tenant_id` for the tenant-scoped list.
- 211c: helpers in
  `apps/receiver/internal/store/memberships.go`:
  - `UpsertMembership(ctx, m)`,
    `RemoveMembership(ctx, tenantID, userID)`,
    `ListMemberships(ctx, userID)`,
    `GetMembership(ctx, tenantID, userID)`.
- 211d: helpers in
  `apps/receiver/internal/store/tokens.go`:
  - `MintDashboardToken(ctx, tenantID, label) (raw string,
    err)` — generates a 32-byte random token, stores
    `sha256(raw)`, returns the raw value once.
  - `ValidateDashboardToken(ctx, tenantID, raw) (bool, err)`
    — constant-time compare on the SHA-256 digest.
  - `RevokeDashboardToken(ctx, tenantID, raw)`,
    `ListDashboardTokens(ctx, tenantID)`.

## Files

- `apps/receiver/internal/store/migrations.go`
- `apps/receiver/internal/store/memberships.go` (new)
- `apps/receiver/internal/store/memberships_test.go` (new)
- `apps/receiver/internal/store/tokens.go` (new)
- `apps/receiver/internal/store/tokens_test.go` (new)

## Exit criterion

`MintDashboardToken("acme", "oncall-laptop")` returns a 64-char
random token (the row stores its SHA-256, never the raw
value). `ValidateDashboardToken("acme", token)` returns true;
`RevokeDashboardToken` makes it false. `ListMemberships(42)`
returns the user's tenants with their roles. Migrations are
idempotent.

## Depends on

- BOOP-210

## Stack slot

06.

## Note

The raw token is returned exactly once from `MintDashboardToken`.
The store never persists it. The dashboard UI must show the
token in a copy-to-clipboard modal and never request it again.
This is the same security shape as GitHub PAT mint.