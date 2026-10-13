# BOOP-270: store — tenant_config schema

## Status

Landed (`86d9ba2`) with the tenant-config wave. Exit-criterion verification: not recorded.


## Goal

Add the `tenant_config` table that holds the per-tenant review
configuration the UI edits: persona, per-stage model overrides,
default lens set, budget cap, runner image, runner resources,
setup manifest, retention, allowed repos, custom lenses.

## Sub-tickets

- 270a: add the migration. Columns:
  - `tenant_id text pk references tenants(id)`.
  - `persona jsonb` —
    `{name, voice, signature, vocabulary, sample_lines}`.
  - `models jsonb` — the `agents.yaml` shape, one row per
    stage (`walkthrough`, `classify`,
    `experts:code_quality`…`experts:deep`, `narrate`,
    `ste_polisher`).
  - `default_lens_set text[]` — names of the lenses the
    runner should run.
  - `budget jsonb` —
    `{monthly_usd_cap, period_start, alert_threshold_pct,
    on_cap_behavior}` where `on_cap_behavior` is one of
    `pause`, `continue`, `continue_bill_overage`.
  - `runner_image jsonb` —
    `{repository, tag, digest}`.
  - `runner_resources jsonb` —
    `{cpu_request, cpu_limit, memory_request, memory_limit,
    active_deadline_seconds, per_stage_timeouts}`.
  - `setup_manifest jsonb` — the parsed
    `.boop/setup.yaml` content (BOOP-202).
  - `retention jsonb` —
    `{artifact_days, log_days, finding_days}`.
  - `allowed_repos jsonb` — explicit allowlist, defaults to
    `["*"]`.
  - `custom_lenses jsonb` — array of
    `{name, prompt, lens_set}` overrides.
  - `updated_at timestamptz not null default now()`,
    `updated_by text` (the GitHub login from the session JWT).
- 270b: helpers in
  `apps/receiver/internal/store/tenant_config.go`:
  - `GetTenantConfig(ctx, tenantID)`,
  - `UpsertTenantConfig(ctx, c)`,
  - `PatchTenantConfigField(ctx, tenantID, field, value,
    actor)` — atomic JSONB merge for single-field updates
    from the UI. Writes an `audit_events` row tagged
    `config.<field>.update` (the table exists at
    `audit_events` in `apps/receiver/internal/store/audit.go`;
- 270c: add `tenant_config` to the seed for the homelab
  tenant (`BOOP_HOMELAB_TENANT_ID`) with the current persona
  and defaults. Keeps the homelab working through the
  migration window.

## Files

- `apps/receiver/internal/store/migrations.go`
- `apps/receiver/internal/store/tenant_config.go` (new)
- `apps/receiver/internal/store/tenant_config_test.go` (new)

## Exit criterion

The seed runs at startup. The homelab tenant row exists with
the existing persona + defaults.
`GetTenantConfig("acme")` returns the seeded row.
`PatchTenantConfigField("acme", "persona", newJSON)` replaces
the persona subtree without touching the rest of the row,
and an `audit_events` row records the actor + diff.

## Depends on

- BOOP-210 (tenants table exists)

## Stack slot

22.