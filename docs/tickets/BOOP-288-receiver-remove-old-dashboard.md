# BOOP-288: receiver — remove old Go-rendered dashboard

## Status

Landed with the enterprise stack tail (`617a38a`, PR #306). Exit-criterion verification: not recorded.


## Goal

Delete the `apps/receiver/internal/dashboard/` package, the
`/dashboard/*` routes, the embedded `templates/*.html` files,
and the legacy `RUNNER_TOKEN` env var. The Go receiver serves
the API only; the new Next.js UIs handle every operator
surface.

## Sub-tickets

- 288a: remove the `dashboard` package and its `templates/`
  directory. Confirm no other package imports from it.
- 288b: remove the `dashboard.RegisterRoutes` call from
  `apps/receiver/cmd/receiver/main.go`. Drop the legacy
  `RUNNER_TOKEN` env var read; the receiver now fails to
  boot if `BOOP_JOB_TOKEN_SECRET` is unset (already enforced
  by BOOP-213d).
- 288c: remove the existing `dashboardToken` wiring in
  `apps/k8s/base/deployment.yaml`. The Next.js apps handle
  their own auth.
- 288d: remove `apps/receiver/internal/webhook/dashboard*.go`
  files (the old `dashboard_get.go`, `dashboard_post.go`, and
  `dashboard.go` router files that served the data-layer
  reads / writes). Replace the data-layer POST endpoints with
  the per-tenant routes from BOOP-274 (already shipped).
- 288e: keep the per-Job token endpoint and the artifacts
  endpoints (BOOP-213, BOOP-221). They live under
  `/api/runs/<jobName>/...` and are not part of the
  `/dashboard/*` namespace. Move them into
  `apps/receiver/internal/webhook/jobs.go` so they survive
  the package deletion.
- 288f: clean up the `BOOP_LEGACY_*` env vars. After this
  ticket, the only token secret is `BOOP_JOB_TOKEN_SECRET`
  and the only cookie is `boop_session` (tenant) /
  `boop_admin_session` (admin).

## Files

- `apps/receiver/internal/dashboard/` (deleted)
- `apps/receiver/cmd/receiver/main.go`
- `apps/k8s/base/deployment.yaml`
- `apps/receiver/internal/webhook/dashboard*.go` (deleted)
- `apps/receiver/internal/webhook/jobs.go` (new; absorbs the
  per-Job + artifacts routes from the old `dashboard.go`)

## Exit criterion

`go build ./...` succeeds. The receiver serves
`/webhook/<slug>`, `/webhook/legacy`, `/api/admin/*`,
`/api/tenants/*`, `/api/runs/<jobName>/*`, `/auth/*`, and
`/healthz` only. `kubectl exec` into the receiver pod returns
no `/dashboard/*` paths. The Next.js UIs render every screen
that the old dashboard served.

## Depends on

- BOOP-285, BOOP-286, BOOP-287 (UI feature-complete)

## Stack slot

40 (top of the stack).

## Note

The `/webhook/legacy` path stays open until BOOP-241e's
follow-up cuts it over. That cutover ticket ships after this
stack lands.