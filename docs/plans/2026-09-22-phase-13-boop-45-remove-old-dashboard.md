# Plan: BOOP-45 — receiver: remove old Go-rendered dashboard

Date: 2026-09-22 · Status: draft · Phase 13 · Ticket:
[BOOP-45](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/qtsscbk36elshceilf1ztysl)
(stack slot 40; depends on BOOP-42/BOOP-43/BOOP-44 — all landed).
Follow-on plans: [289](./2026-09-22-phase-14-boop-46-cli-multi-tenancy.md)
· [290](./2026-09-22-phase-15-boop-47-postgres.md)
· [291](./2026-09-22-phase-16-boop-48-personas.md)
· [292](./2026-09-22-phase-17-boop-49-experts.md).

## Goal (ticket, restated)

Delete the Go dashboard: the `internal/dashboard/` package,
its templates, the old dashboard routes, and the legacy
`RUNNER_TOKEN` read. The receiver serves the API only.
Exit criterion: `go build ./...` succeeds; the receiver
serves `/webhook/<slug>`, `/webhook/legacy`, `/api/admin/*`,
`/api/tenants/*`, `/api/runs/<jobName>/*`, `/auth/*`,
`/healthz` only; the UIs cover every screen the dashboard
served.

## Current state (verified)

- `internal/dashboard/` is seven Go files + `templates/`:
  `dashboard.go` (9.3K), `dashboard_test.go` (32.7K),
  `store_iface.go`, `views.go`, `views_admin.go`,
  `views_ops.go`, `views_runs.go`.
- `cmd/receiver/main.go` still reads `RUNNER_TOKEN`
  (gates `/api/runs/{id}/rerun`, warns when unset) — the
  BOOP-13 per-Job token took over every other runner POST.
- `admin_settings.go`'s secret-rotation status lists
  `RUNNER_TOKEN`; `findings.go`/`handler.go` reference the
  dashboard in comments and store reads.
- **288d's named files do not exist**: there are no
  `internal/webhook/dashboard*.go` files — the old
  data-layer routes live inside `internal/dashboard/` and
  its registration in `main.go`. The plan deletes the
  package, not phantom files.
- No `BOOP_LEGACY_*` env vars exist by that name (288f's
  target is the `RUNNER_TOKEN` read + any deployment-side
  token wiring — verify `deployment.yaml`'s actual
  `dashboardToken`-adjacent keys at implementation).

## Decisions

D1 — Sequencing conflict with 289e, resolved here: 288
removes the dashboard package and routes but **keeps the
`RUNNER_TOKEN` read on `/api/runs/{id}/rerun`** until the
`/webhook/legacy` cutover (BOOP-23, post-stack). 289e's
deprecation window depends on that endpoint staying
token-gated. Removing the env read now would kill the CLI's
legacy path before its replacement exists. 288 therefore
drops the dashboard, 289e deprecates, the cutover ticket
deletes the read. This re-orders the ticket's 288b by one
release.

D2 — `admin_settings.go`'s secret-rotation status keeps
reporting `RUNNER_TOKEN`'s presence while it exists (D1);
it gains a `deprecated: true` marker and drops off the list
at cutover.

D3 — The per-Job token + artifact endpoints (BOOP-13/BOOP-18)
absorb into `internal/webhook/jobs.go` exactly as the
ticket says — verify their current home (they may already
be in `webhook/`) and move only what the dashboard package
owns.

D4 — `store_iface.go`: if the webhook package references
the dashboard's store interface, promote it to
`internal/webhook/` (or reuse the store's concrete type);
the interface does not survive as a shim.

D5 — Route surface after the deletion (exit criterion):
`/webhook/<slug>`, `/webhook/legacy`, `/api/admin/*`,
`/api/tenants/*`, `/api/runs/<jobName>/*`, `/auth/*`,
`/healthz`. A test asserts the mux has no `/dashboard`
prefix (negative route test in `webhook_test.go`).

## Work plan

1. Move the per-Job/artifact handlers into
   `internal/webhook/jobs.go` (D3); delete
   `internal/dashboard/` + `templates/`; drop the
   `dashboard.RegisterRoutes` call from `main.go` (keeping
   the `RUNNER_TOKEN` read per D1).
2. Sweep webhook comments/imports that reference the
   dashboard package (`handler.go`, `reviews.go`,
   `findings.go`, `metrics.go`, `tenant_api.go` — the grep
   hits are comments and tests; confirm no imports).
3. Add the negative route test (D5) + run the suite.
4. k8s: remove the legacy token env wiring from
   `deployment.yaml` if present (288c), keeping
   `BOOP_JOB_TOKEN_SECRET` + session secrets.
5. Docs: receiver.md route table (drop `/dashboard/*`),
   operations.md (the operator screens now live in the
   UIs), tickets README.
6. Verify + land.

## Build order & commands

```
go build ./... && go vet ./...
make -C apps/receiver test
# negative test: GET /dashboard/* → 404
# route surface check against the exit-criterion list
```

## Exit criterion mapping

- Build green + route surface → steps 1, 5.
- No `/dashboard/*` in the pod → negative test + the
  registration removal.
- UI coverage → the Phase 11/12 landings already shipped
  every screen; the landing commit lists any dashboard-only
  view that lacked a UI home (none expected — the UI wave
  was feature-complete per 288's Depends on).

## Risks / open questions

- The dashboard's store reads may share SQL helpers the
  API surface also uses — delete the package, not the
  helpers; confirm with `go build ./...` after each
  deletion batch.
- The `/webhook/legacy` cutover ticket (BOOP-23) is
  post-stack — D1 leaves it a documented TODO.

## Effort

About one day: deletions + move 3h, negative tests 1h,
docs 1h, verify 1h.
