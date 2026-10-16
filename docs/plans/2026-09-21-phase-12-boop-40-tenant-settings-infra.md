# Plan: BOOP-40 — web-tenant: settings (budget, runner, setup, secrets)

Date: 2026-09-21 · Status: draft · Phase 12 · Ticket:
[BOOP-40](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/imzf8vw4ojjl83wv4t5a00r5)
(stack slot 35; depends on BOOP-30 (landed), BOOP-37,
BOOP-35). Wave plans:
[279](./2026-09-21-phase-11-boop-36-admin-auth-tenants.md)
· [280](./2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md)
· [281](./2026-09-21-phase-12-boop-38-tenant-run-detail.md)
· [282](./2026-09-21-phase-12-boop-39-tenant-settings-config.md)
· [284](./2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md)
· [285](./2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md)
· [286](./2026-09-21-phase-11-boop-43-admin-tenant-detail.md)
· [287](./2026-09-21-phase-11-boop-44-admin-platform-views.md).

## Goal (ticket, restated)

The remaining infra-facing tenant settings: budget, runner
image + resources, the `.boop/setup.yaml` editor, and the
secrets page. Exit criterion: a $50 monthly cap with
`pause` behavior rate-limits the next over-cap Job; a
pinned runner digest is what the next Job pulls; a pasted
OpenRouter key is what the next Job's runner reads.

## Current state

- Budget + runner fields PATCH through the landed config
  API; `submitJob` already reads them after the BOOP-21
  cap check and inlines them on the Job (BOOP-30) — the
  budget and runner halves of the exit criterion are
  receiver-complete, this ticket is screens + verification.
- Setup manifest: the runner reads `.boop/setup.yaml`
  (BOOP-8); there is no machine-readable schema file in
  the repo yet and no validate/test endpoint.
- Secrets: the store keeps only the per-tenant GitHub App
  credentials (KMS envelope, BOOP-12). **There is no
  per-tenant OpenRouter key storage** — this is the
  load-bearing receiver gap for the third exit-criterion
  clause.

## Decisions

D1 — Budget screen: monthly USD cap, alert threshold
percentages, `on_cap_behavior` enum
(`pause|continue|continue_bill_overage` — the validator's
exact values), all through `<ConfigForm>` → PATCH `budget`.
Usage progress bar reads `getTenantKPIs` (cost_this_month
vs monthly_budget_usd) — no new endpoint (the ticket's
"billing endpoint" reference resolves to the KPI block).

D2 — Runner screen: image source (`stable` / `latest` /
pinned tag) + digest display, CPU + memory request/limit,
active deadline, per-stage timeouts — `ConfigForm` over
`runner_image` + `runner_resources`, mirroring the
validators. Digest display: `stable`/`latest` resolve
receiver-side at submit time; the screen shows the pinned
value and the source mode, not a live digest lookup.

D3 — Setup screen: client-side YAML parse + validation.
Extract the setup-manifest schema into a standalone JSON
Schema file (`apps/runner/src/lib/setup-manifest.schema.json`,
generated from or hand-mirrored beside the runner's TS
validator), validate in the browser (no new endpoint).
Editor = textarea + validate button + error list.
Deviation: the "Test on a sample PR" button ships disabled
with a tooltip — no endpoint exists, it is not in the exit
criterion, and a setup-only Job path is its own ticket
(follow-up noted).

D4 — Secrets (receiver, load-bearing): store migration v16
(or v17 if BOOP-36's `platform_admins` took v16) adds
`tenant_secrets` (`tenant_id`, `kind` PK, `enc` BLOB —
reusing `internal/kms` envelope, `fingerprint`,
`rotated_at`, `updated_by`). New endpoints:

- `GET /api/tenants/{id}/secrets` → fingerprints + stamps
  only (never bytes).
- `PUT /api/tenants/{id}/secrets/{kind}` → encrypt + store,
  audit `secret.update`, return the new fingerprint.
  `kind: openrouter` first. `submitJob` decrypts the tenant's
  OpenRouter key when present and sets
  `BOOP_OPENROUTER_API_KEY` on the Job; the platform key
  stays the fallback. Rotation: the client generates a random
  suggestion locally (no endpoint).

D5 — Secrets screen: `<SecretInput>` (BOOP-35) with
fingerprint + rotation stamp, replace flow → PUT, GitHub
App credentials rendered read-only (fingerprint of the
client secret + created stamp from the tenants row), and
the secret-write audit trail listed from `listTenantAudit`
filtered on `secret.update`.

D6 — Wire shape: secrets are their own resource (not
`FieldDocument` config fields) because values must never
round-trip through the config PATCH surface or its audit
diffs.

## Work plan

1. Receiver: migration (+`tenant_secrets`), KMS-envelope
   helpers, GET/PUT secret endpoints, `submitJob`
   per-tenant key injection, audit action, spec additions,
   api-drift clean.
2. web-tenant: budget screen (D1).
3. Runner screen (D2).
4. Setup screen: schema file + editor (D3).
5. Secrets screen (D4/D5).
6. Verify + docs.

## Build order & commands

```
make -C apps/receiver test && make -C packages/api-client api-drift
pnpm typecheck && pnpm lint && pnpm test
pnpm --filter @boop/web-tenant dev
# manual: set $50 + pause → next over-cap Job acks rate_limited
#   (BOOP-21 path, seeded runs verify)
# manual: pin a digest → next Job's pod spec shows it
# manual: paste an OpenRouter key → next Job runs with it
#   (verify: runner log line or the Job env)
```

## Exit criterion mapping

- Budget cap → rate_limited ack: config PATCH → BOOP-21
  check (landed) — verify on a seeded over-cap run.
- Pinned digest pulled: PATCH `runner_image` → submitJob
  inlining (landed) — verify in the Job spec.
- OpenRouter key read by the runner: D4's submitJob
  injection — verify on the next Job.

## Doc & CI touchpoints

- docs/secrets.md: `tenant_secrets` table + the KMS
  envelope reuse + rotation guidance.
- docs/receiver.md: the two secret endpoints + submitJob
  injection.
- docs/operations.md: how to rotate a tenant key as an
  operator (SQL + KMS notes).
- tickets README: land BOOP-40.

## Risks / open questions

- Migration numbering depends on what BOOP-36/BOOP-44 land
  first — coordinate v16/v17 across the three tickets.
- Decrypt-on-submit puts the per-tenant key in Job env:
  same exposure class as the platform key today; document
  it, don't pretend otherwise.
- The setup schema extraction must not fork the runner's
  validator silently — a comment cross-link plus a test
  that pins one fixture against both sides.

## Effort

2–2.5 days: receiver secrets work 1d, budget + runner
screens 0.5d, setup editor 0.5d, secrets screen 0.25d,
verify + docs 0.25–0.5d.
