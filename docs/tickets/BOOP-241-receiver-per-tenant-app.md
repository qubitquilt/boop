# BOOP-241: receiver — per-tenant GitHub App onboarding

## Status

Landed (`a60e19f`) with the per-tenant App onboarding wave. Exit-criterion verification: not recorded.


## Goal

The receiver handles the `installation` webhook event from a
tenant's first-time GitHub App install. The onboarding flow
creates the tenant row, generates the `IngressRoute` CR
(BOOP-240), kicks off the repo PVC onboarding Job (BOOP-214),
and redirects the user to the dashboard with their first
session JWT.

## Sub-tickets

- 241a: add the `installation` event branch in
  `apps/receiver/internal/webhook/installation.go`. Handle
  `action in {"created", "updated"}`. Verify the webhook
  signature using the shared App's signing key (the per-
  tenant App's secret is created by GitHub at install time and
  delivered via this very webhook).
- 241b: persist the new tenant. Create the `tenants` row from
  the installation payload (`id` = the installing org slug,
  `github_app_id` = the App id). Encrypt and store the App's
  `client_id`, `client_secret`, and `webhook_secret` using
  the KMS provider (BOOP-212).
- 241c: per-repo onboarding. For each repo in the
  installation's `repositories` list, call
  `OnboardTenantRepo` (BOOP-214b) and write the
  `tenant_repos` row.
- 241d: membership + first session. Insert a
  `tenant_memberships` row for the installing user with
  `role = 'admin'` (their GitHub user id from the webhook
  payload's `sender`). Issue a 24-hour session JWT (shape
  from BOOP-250) and return it in the
  `X-Boop-Session-Setup` response header. The onboarding page
  reads the header, stores the JWT in the `boop_session`
  cookie, and redirects to `/t/<slug>/home`.
- 241e: 30-day coexistence window. The legacy single-App path
  at `/webhook/legacy` (BOOP-240d) stays open for existing
  tenants. A follow-up ticket (post-288) drops it once every
  tenant has migrated. Track the removal as a separate ticket
  so the cutover is reversible during the window.
- 241f: handle `installation.repositories` events for adding
  and removing repos from an existing installation. Each
  addition triggers `OnboardTenantRepo`; each removal deletes
  the `tenant_repos` row and schedules a PVC cleanup Job.

## Files

- `apps/receiver/internal/webhook/handler.go` (route
  registration for `installation` event)
- `apps/receiver/internal/webhook/installation.go` (new)
- `apps/receiver/internal/webhook/installation_test.go` (new)
- `apps/receiver/internal/webhook/handler_test.go` (extend
  coverage for the install event)

## Exit criterion

A new tenant installs the GitHub App on the `qubitquilt` org.
The webhook fires. The receiver creates a `tenants` row with
`id = "qubitquilt"`, the encrypted App credentials, a
`tenant_memberships` row for the installing user, and a
`tenant_repos` row per repo in the install. The `IngressRoute`
CR `boop-webhook-qubitquilt` appears. The PVC onboarding Job
starts. The response carries `X-Boop-Session-Setup: <jwt>`;
the user's browser stores it and lands on the dashboard
authenticated as a tenant admin.

## Depends on

- BOOP-240

## Stack slot

18.