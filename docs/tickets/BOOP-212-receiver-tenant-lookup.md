# BOOP-212: receiver — tenant lookup by installation_id + KMS envelope

## Status

Landed with the tenant-foundation wave (`fe55231`, PR #230). Exit-criterion verification: not recorded.


## Goal

`HandleWebhook` resolves the tenant from `installation_id`
(header or body) before any HMAC verify. The receiver keeps a
single shared App for now (the homelab migration); per-tenant
Apps land in BOOP-241. Separately, wire KMS-backed envelope
encryption for the secret columns reserved by BOOP-210.

## Sub-tickets

- 212a: add `LookupTenantByInstallation(ctx, installationID)` in
  `apps/receiver/internal/store/tenants.go`. Returns the
  matching row or `ErrUnknownTenant`. Indexes on
  `tenants.github_app_id` make the lookup O(1).
- 212b: in `apps/receiver/internal/webhook/handler.go`, call
  the lookup after `parseInstallationID` and before
  `verifySignature`. If no tenant matches, fall through to the
  legacy single-App path so existing installs do not break
  during the migration window. Log a structured warning so
  un-mapped installations are visible.
- 212c: when a tenant matches, decrypt its `webhook_secret_enc`
  via the KMS provider (212d) and use the plaintext for HMAC
  verify instead of the `WEBHOOK_SECRET` env var.
- 212d: KMS envelope encryption. Add
  `apps/receiver/internal/kms/envelope.go` — at the package
  level, not inside `store/`, so the store layer stays unaware
  of crypto. The provider interface:
  - `Encrypt(ctx, plaintext) ([]byte, error)`
  - `Decrypt(ctx, ciphertext) ([]byte, error)`
  Reads the KEK from a Secret referenced by `BOOP_KMS_KEK_NAME`
  in `apps/receiver/cmd/receiver/main.go` and exposes the DEK
  via the OpenBao Transit-style pattern (decrypt locally with
  the cluster-supplied DEK; rotate by re-issuing the Secret).
  A `noop` provider ships for local development
  (`BOOP_KMS_PROVIDER=noop`); tests inject a fake.
- 212e: seed the homelab tenant (`BOOP_HOMELAB_TENANT_ID`) at
  receiver startup when the tenant table is empty. The seed
  reads the legacy `WEBHOOK_SECRET` env var and writes an
  encrypted copy into `tenants.webhook_secret_enc`, then drops
  the env-var fallback the next time the receiver starts
  without `BOOP_KEEP_LEGACY_WEBHOOK_SECRET=1`.

## Files

- `apps/receiver/internal/kms/envelope.go` (new)
- `apps/receiver/internal/kms/envelope_test.go` (new)
- `apps/receiver/internal/store/tenants.go` (add lookup,
  decrypt helper)
- `apps/receiver/internal/webhook/handler.go`
- `apps/receiver/cmd/receiver/main.go` (KMS provider init,
  homelab seed)

## Exit criterion

A webhook from the existing homelab App with
`installation_id=1` verifies against the encrypted secret read
from the DB. A webhook for a future per-tenant App with
`installation_id=2` verifies against that tenant's encrypted
secret. Removing the legacy `WEBHOOK_SECRET` env var after the
seed has run does not break the homelab webhook. Setting
`BOOP_KMS_PROVIDER=noop` runs the receiver without KMS for
local dev.

## Depends on

- BOOP-211

## Stack slot

07.

## Note

The KMS provider hook lives in `main.go` so it is a single
process-wide init. The store helpers take an interface; tests
inject a fake provider. This keeps the KMS-specific code out of
the store layer and lets the receiver boot without the cluster's
KMS being available in CI (with `BOOP_KMS_PROVIDER=noop`).