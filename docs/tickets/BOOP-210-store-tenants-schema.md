# BOOP-210: store — tenants + tenant_repos schema

## Status

Landed with the tenant-foundation wave (`fe55231`, PR #230). Exit-criterion verification: not recorded.


## Goal

Add the `tenants` and `tenant_repos` tables to the store. New
migrations in `apps/receiver/internal/store/migrations.go`.
Read and write helpers in
`apps/receiver/internal/store/tenants.go`.

## Sub-tickets

- 210a: add the `tenants` migration. Columns from the prior
  design doc:
  - `id text pk` — the tenant slug, e.g. `acme`.
  - `display_name text not null`.
  - `plan text not null` — one of `solo`, `power_solo`,
    `team`, `enterprise`. Maps to BOOP-260.
  - `github_app_id bigint`.
  - `github_app_client_id text`,
    `github_app_client_secret_enc blob`,
    `webhook_secret_enc blob` — the last two are
    KMS-envelope-encrypted blobs (BOOP-212 wires the KMS
    provider; this migration reserves the column shape and
    leaves the values `null`).
  - `openrouter_api_key_enc blob`,
    `openrouter_monthly_budget_usd numeric(10,2)`.
  - `daily_review_limit int not null default 0`.
  - `monthly_review_limit int not null default 0`.
  - `priority_class text not null default 'boop-low'`.
  - `storage_quota_gb int not null default 1`.
  - `paused boolean not null default false`.
  - `created_at timestamptz not null default now()`,
    `updated_at timestamptz not null default now()`.

  Column type notes (SQLite-targeted; BOOP-290 retargets at
  Postgres):
  - `blob` here is the SQLite `BLOB` type. The Postgres
    equivalent is `BYTEA` (no `BYTEA` in SQLite); the
    migration in this ticket stays on `BLOB` because the
    store is still SQLite (see
    `apps/receiver/internal/store/store.go`). When
    BOOP-290 lands, the column retargeting is a sed-grade
    edit (BLOB → BYTEA) plus the migration that creates the
    table at v(N) on Postgres.
  - `numeric(10,2)` is a Postgres syntax; SQLite is
    type-affinity based and accepts any numeric literal
    into a `NUMERIC` column. We declare the column as
    `NUMERIC` (SQLite parses the rest as a type-affinity
    hint) so the BOOP-290 Postgres rewrite is a no-op on
    the column shape.
  - `boolean` is SQLite's `INTEGER` 0/1 convention. The
    type name `BOOLEAN` is preserved so the BOOP-290
    rewrite is a no-op.
- 210b: add the `tenant_repos` migration. Columns:
  - `tenant_id text not null references tenants(id)`.
  - `owner text not null`, `name text not null`.
  - Composite primary key `(tenant_id, owner, name)`.
  - `pvc_name text`, `lease_name text` — both nullable until
    BOOP-214 provisions them.
  - `default_branch text not null default 'main'`.
  - `lfs_enabled boolean not null default false`.
  - `onboarding_state text not null default 'pending'` —
    one of `pending`, `provisioning`, `ready`, `stale`,
    `failed`.
  - `last_synced_at timestamptz`, `last_synced_sha text`.

  Same `timestamptz` note as 210a — SQLite stores ISO-8601
  text, the column declaration matches the future Postgres
  shape so BOOP-290 is a no-op on the column.
- 210c: helpers in
  `apps/receiver/internal/store/tenants.go`:
  - `GetTenant(ctx, id)`,
    `UpsertTenant(ctx, t)`,
    `ListTenants(ctx)`,
    `PauseTenant(ctx, id, paused bool)`.
  - `GetTenantRepo(ctx, tenantID, owner, name)`,
    `UpsertTenantRepo(ctx, r)`,
    `ListTenantRepos(ctx, tenantID)`,
    `MarkOnboardingState(ctx, tenantID, owner, name,
    state)`.
- 210d: backfill + drop the legacy `installations` table.
  The `installations` table (created in `migrateV1`) and the
  new `tenants` table both hold "the GitHub App customer"
  but with different keys: `installations.id` is the GitHub
  installation id (int64) and `tenants.id` is the slug
  (`acme`). BOOP-210 ships the new table, but the receiver
  webhook path still reads `installations` for `paused` /
  `lens_opt_out`. Without a backfill the operator pause and
  the lens opt-out would be invisible after BOOP-210 lands.
  210d adds:
  - On `migrateV8` open: for every row in `installations`,
    upsert a row in `tenants` with `id = account_login`,
    `display_name = account_login`, `plan = 'solo'`,
    `github_app_id = installations.id`, and copy
    `paused` into `tenants.paused`.
  - Stop writing `installations` from the GitHub poll
    (`UpsertInstallations` becomes a no-op until
    BOOP-212's tenant lookup replaces the path). The poll
    itself keeps running so an offline install is still
    visible in `/api/installations`.
  - Keep `installations` around (do not DROP) until
    BOOP-212 reads `tenants` exclusively for the
    `installation_id → tenant_id` lookup. Drop the table
    inside BOOP-212, not here.
  - The legacy `paused` and `lens_opt_out` columns on
    `installations` stay; BOOP-212 migrates them onto
    `tenants` and removes them in a follow-up ALTER.

## Files

- `apps/receiver/internal/store/migrations.go` (add both
  migrations)
- `apps/receiver/internal/store/tenants.go` (new)
- `apps/receiver/internal/store/tenants_test.go` (new)

## Exit criterion

The receiver starts against an empty database; `UpsertTenant`
writes a row; `GetTenant(id)` reads it back; `ListTenants`
returns it. `UpsertTenantRepo` round-trips. Migrations are
idempotent — re-running is a no-op.

## Depends on

- BOOP-203

## Stack slot

05.

## Note

Encrypted columns use SQLite `BLOB` (Postgres `BYTEA`
in BOOP-290). The migration here just reserves the column
shape; BOOP-212 wires the KMS-backed envelope. Reads of
`null`-encrypted columns fail closed until BOOP-212 lands.

210d is non-optional: without the backfill the operator's
existing pause / lens_opt_out settings are silently dropped
when the receiver switches to `tenants` (BOOP-212). It
defers the `installations` DROP to BOOP-212 because the
GitHub poll still writes there until that ticket lands.