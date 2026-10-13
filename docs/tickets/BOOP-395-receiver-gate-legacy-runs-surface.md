# BOOP-395: receiver — gate the legacy dashboard GET surface

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded. Maintainer decision settled (README): gate the legacy surface; `RUNNER_TOKEN` removed.


## Goal

Five read routes and one write route still carry the pre-BOOP-325
auth model — none at all:

```
GET  /api/reviews          main.go:740
GET  /api/installations    main.go:741
GET  /api/runs             main.go:742
GET  /api/runs/{id}        main.go:743
GET  /api/stats            main.go:744
POST /api/runs/{id}/rerun  legacy RUNNER_TOKEN (rerun.go:191-196)
```

The code comment (`runs_get.go:9-13`) says "open within the
cluster… if they move behind an Ingress, the auth layer sits in
front". That condition is already false: web-admin's same-origin
proxy rewrites `/api/:path*` to the receiver (`next.config.mjs:15-17`)
and its middleware deliberately does not gate `/api/*`
(`middleware.ts:24-27`, on the stated assumption that "the receiver
answers unqualified calls with 401/403 on its own" — which these
routes do not). Net effect: run rows across every tenant, cost and
token telemetry, installation lists, and the stats rollups are
readable by anyone who can reach the admin origin; rerun is
writable by anyone holding `RUNNER_TOKEN` (unset in fresh deploys —
fails closed — but present in environments migrated from the old
dashboard).

**Flagged: security posture change** — settled with the maintainer
before the diff, per the always-on rules.

## Scope

### 1. Gate the reads

Wrap all five GETs in
`authHandler.RequireSession(authHandler.RequirePlatformAdmin(...))`
— the data is cross-tenant platform data; member sessions learn
nothing from them, so `RequirePlatformAdmin` is the honest gate, not
just `RequireSession`.

### 2. Rerun cutover

`POST /api/runs/{id}/rerun` → point the route at the admin gate and
delete the `checkRunnerToken` branch (BOOP-393 shares the core with
`POST /api/admin/runs/{id}/rerun`; after the cutover the legacy path
is a URL alias, kept only if the CLI still needs migration time).

### 3. Caller sweep (the part that makes this safe to land)

Every caller must be identified **before** the gate lands:

- **web-admin / web-tenant**: grep for the five paths — the tenant
  console should have none; the admin console's replacements landed
  in BOOP-383.
- **apps/cli**: `boop runs`/`stats` commands ride session auth since
  BOOP-289; verify each command's actual path list and switch any
  legacy call to the admin mirror (CLI commands that call these are
  operator commands — platform-admin session required; the CLI's
  403 rendering must say "platform admin required", not "unauthorized").
- **smoke tests / e2e**: `main.go`'s smoke round-trip and any
  script hitting these paths must present a session or use a
  job-token route.
- The receiver's own boot checks: after this ticket, grep proves no
  `/api/runs`-family route registers without a gate (the endpoint
  sweep is the acceptance test, not a hope).

### 4. Delete the legacy `RUNNER_TOKEN` read

After the rerun cutover, `Config.RunnerToken` has no callers —
BOOP-288 kept it alive *only* for rerun. Remove the env read, the
`checkRunnerToken` helper, and the `docs/secrets.md` row (or move
it to a deprecation note if homelab-infra still exports it — the
ExternalSecret side is the other repo's cleanup, coordinate there).

## Non-goals

- No shape changes to any response — the gate is the only behavior
  change, so existing (authorized) callers see identical bytes.
- No new endpoints (BOOP-383 owns those).
- No `/webhook/legacy` changes — that is BOOP-241e's separate
  cutover.

## Acceptance

- Unauthenticated `GET /api/runs` (and each sibling) through the
  web-admin proxy → 401/403; with an admin session → 200, bytes
  identical to pre-change.
- `POST /api/runs/{id}/rerun` without any token → 401; with an
  admin session → behaves exactly as BOOP-393's route.
- `grep -rn '"/api/runs\|"/api/stats\|"/api/reviews\|"/api/installations' apps/receiver/cmd/receiver/main.go`
  shows every remaining registration wrapped in the admin middlewares.
- `make -C apps/receiver test && make vet` green; e2e green with the
  gate on (the mock receiver mirrors the 403s).

## Effort

~150 lines: ~40 gates, ~40 rerun cutover, ~40 CLI/e2e sweep, ~30
env removal.

## Related

- BOOP-383 — the admin surface callers move to
- BOOP-393 — the session-gated rerun this cutover completes
- BOOP-325 — the auth-model unification this finishes
- BOOP-241e — the sibling legacy cutover (`/webhook/legacy`)
