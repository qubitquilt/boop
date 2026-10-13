# BOOP-273: receiver — tenant config API endpoints

## Status

Landed (`8a3e3c4`) with the tenant-config API wave. Exit-criterion verification: not recorded.


## Goal

Serve the per-tenant config CRUD that the tenant settings UI
calls. Each PATCH target is a single JSON subtree of
`tenant_config` so the UI forms can update one field at a
time.

## Sub-tickets

- 273a: register routes in
  `apps/receiver/internal/webhook/tenant_config.go`:
  - `GET /api/tenants/<id>/config` — returns the full
    `tenant_config` row.
  - `PATCH /api/tenants/<id>/config/<field>` where `<field>`
    is one of `persona`, `models`, `default_lens_set`,
    `budget`, `runner_image`, `runner_resources`,
    `setup_manifest`, `retention`, `allowed_repos`,
    `custom_lenses`.
  Both gated on `RequireTenantRole("admin")` from BOOP-251.
- 273b: validate each patch against the JSON schema for that
  field. `persona` has a fixed shape; `models` matches
  `agents.yaml`; `budget` has a numeric cap and an enum
  `on_cap_behavior`; etc. Reject with 422 on schema failure
  and write the error to the audit log. Schemas live in
  `apps/receiver/internal/tenantconfig/schema/` (one file
  per field, generated from JSON Schema sources in
  `apps/runner/src/lib/setup.schema.json` and friends).
- 273c: every PATCH writes an `audit_events` row tagged
  `config.<field>.update` with the actor (from JWT claims),
  before/after JSON diff (RFC 6902 patch format), and IP from
  the request.
- 273d: propagate config changes to the next Job. The Job
  builder in `apps/receiver/internal/webhook/jobbuilder.go`
  reads the live `tenant_config` row at submit time and
  inlines the resolved persona + models + budget + runner
  image into the Job's environment (the work follows the
  BOOP-231 cap check, which is the last thing the handler
  does before `submitJob`).

## Files

- `apps/receiver/internal/webhook/tenant_config.go` (new)
- `apps/receiver/internal/webhook/handler.go` (route
  registration)
- `apps/receiver/internal/webhook/handler_test.go` (extend
  coverage)
- `apps/receiver/internal/tenantconfig/schema/` (new)

## Exit criterion

A tenant admin PATCHes
`/api/tenants/acme/config/persona` with a new voice; the row
updates; the audit log has the diff. A tenant member PATCHing
the same path gets 403. A PATCH with an invalid
`budget.on_cap_behavior` returns 422. The next Job that runs
for the tenant picks up the new persona (verify by reading
the Job spec via `kubectl get job -o jsonpath='{.spec.template.
spec.containers[0].env[?(@.name=="BOOP_PERSONA_JSON")].value}'`).

## Depends on

- BOOP-251, BOOP-270

## Stack slot

25.