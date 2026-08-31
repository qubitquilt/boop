# BOOP-210: store — tenants + tenant_repos schema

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

Encrypted columns use `BLOB`. The migration here just reserves
the column shape; BOOP-212 wires the KMS-backed envelope. Reads
of `null`-encrypted columns fail closed until BOOP-212 lands.