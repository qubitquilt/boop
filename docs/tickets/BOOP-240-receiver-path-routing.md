# BOOP-240: receiver — path-based webhook routing + IngressRoute controller

## Status

Landed (`10014c6`) with the webhook-routing wave. Exit-criterion verification: not recorded.


## Goal

Each tenant's GitHub App webhook URL is
`https://boop.example.com/webhook/<tenant-slug>`. The receiver
resolves the tenant from the URL path prefix before HMAC verify.
The Traefik `IngressRoute` for that prefix is generated and
maintained by a controller running inside the receiver process.

## Sub-tickets

- 240a: register `/webhook/<slug>` on the receiver's mux in
  `apps/receiver/internal/webhook/handler.go` with a path
  parameter for the tenant slug. Reject any other path under
  `/webhook/` with 404. The path parameter passes through to
  the HMAC-verify step so the tenant lookup happens before any
  cryptographic check.
- 240b: in `apps/receiver/internal/webhook/handler.go`, read
  the slug from the path. Look up the tenant by `id = slug`.
  If no match, return 404 (do not fall through to the legacy
  single-App path; that lives under `/webhook/legacy` for the
  duration of the migration).
- 240c: Traefik `IngressRoute` controller in
  `apps/receiver/internal/webhook/router_controller.go`. The
  controller watches `tenants` via the store; when a tenant
  row is created, it emits or patches a Traefik
  `IngressRoute` CR named `boop-webhook-<slug>` in the
  `dev-tools` namespace. On tenant delete, it removes the CR.
  Run the controller as a goroutine in `main.go` with a 30s
  reconcile loop so a missed K8s API call self-heals.
- 240d: legacy coexistence. Keep the existing single-App path
  available at `/webhook/legacy` for the migration window.
  Document the removal in BOOP-241e.

## Files

- `apps/receiver/internal/webhook/handler.go`
- `apps/receiver/internal/webhook/router_controller.go` (new)
- `apps/receiver/internal/webhook/router_controller_test.go`
  (new)
- `apps/receiver/cmd/receiver/main.go` (start the controller)

## Exit criterion

`POST /webhook/acme` from Acme's GitHub App lands at the
receiver with `tenant_id = "acme"` in the audit log. The HMAC
verify uses Acme's webhook secret (decrypted via BOOP-212).
`POST /webhook/legacy` still verifies against the env-var
secret. `POST /webhook/` (no slug) returns 404.
`POST /webhook/nonexistent` returns 404. The `IngressRoute` CR
`boop-webhook-acme` exists in `dev-tools` after Acme
onboarding; deleting the tenant row removes the CR within 30s.

## Depends on

- BOOP-231

## Stack slot

17.

## Note

The Traefik CR must exist before GitHub can deliver the first
webhook for a new tenant. Order the onboarding flow:
1. Create the tenant row in the DB.
2. The controller creates the `IngressRoute` CR (240c).
3. Tell GitHub to start sending webhooks to the new URL.

The controller does steps 1 and 2; step 3 is a manual or
admin-driven step.