# Plan: BOOP-47 — store: Postgres everywhere

Date: 2026-09-22 · Status: draft · Phase 15 · Ticket:
[BOOP-47](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/gfo8ahj97dohif82jww2dad5)
(stack slot 42; sibling to BOOP-46; lands after it in the
README sequence). Sibling plans:
[288](./2026-09-22-phase-13-boop-45-remove-old-dashboard.md)
· [289](./2026-09-22-phase-14-boop-46-cli-multi-tenancy.md)
· [291](./2026-09-22-phase-16-boop-48-personas.md)
· [292](./2026-09-22-phase-17-boop-49-experts.md).

## Goal (ticket, restated)

Replace the SQLite-backed `internal/store` with Postgres:
pgx/v5, ported migrations, docker-compose for dev, k8s env +
init container, `pg_dump` backups, rewritten retention +
health, per-test schemas, and the SQLite dep removed. This
is the JSONB + advisory-lock foundation 291/292 lean on.
**One-way door** — the ticket's Note is the plan's spine.

## Current state (verified)

- Migrations run v1..v19 in one `migrations.go`; the driver
  is `modernc.org/sqlite v1.59.0`; store files match the
  ticket's list (store_db, backup, retention, health, meta,
  store_test).
- `chart/` holds `boop/` only — **the ticket's "existing
  chart/boop-db" does not exist**; the plan creates it.
- `chart/boop-secrets/` templates carry the ExternalSecret
  pattern the new `boop-db-url` secret joins.
- `backup-cronjob.yaml` exists (documented, not wired into
  kustomization) — its Variant B example switches to
  `pg_dump`.

## Decisions

D1 — Driver swap per 290b: `pgx/v5` + `stdlib` (call sites
keep `database/sql`), `Open(ctx, dsn)` +
`OpenFromEnv()` reading `BOOP_DATABASE_URL`, `pgxpool`
(MaxConns 10 / MinConns 2 / lifetime 30m). SQLite pragmas
and `store_db.go` specifics drop.

D2 — Migration porting per 290a, with two additions the
ticket implies but does not state:

- `schema_migrations` becomes the Postgres runner's
  version table (290j), with the startup path wrapped in
  `pg_advisory_xact_lock(<hash>)`.
- Every migration keeps its `migrateVN` step and its v1..v20
  identity (288's v20 `allowed_cli_client_ids` lands on
  SQLite first and ports here) — the renumbering pain from
  the last wave does not repeat because nothing is added,
  only ported.

D3 — Backout discipline (the ticket's Note): the first two
weeks keep the SQL portable — no `ON CONFLICT ... DO
NOTHING` beyond the seeds, no Postgres-only types outside
the declared JSONB columns, no partial indexes that SQLite
cannot express. Tag `boop-receiver:pre-postgres` before the
rollout; the backout is a digest re-point.

D4 — K8s per 290e: `BOOP_DATABASE_URL` from a new
`boop-db-url` key in the `boop-secrets` ExternalSecret
template; reachability init container. **Deviation:** the
in-cluster DB is a NEW minimal `chart/boop-db` (Postgres
StatefulSet + Service + PVC) — the ticket cited a chart
that does not exist; pugquilt keeps the sidecar-free shape
(the receiver Deployment gains no sidecar; an external or
in-cluster Postgres is a deployment-chart concern).

D5 — Tests per 290k: per-test `test_<rand>_<name>` schemas
against `BOOP_TEST_DATABASE_URL`, dropped on `t.Cleanup`;
`t.Parallel()` only within a schema; CI runs the suite
against a `postgres:16-alpine` service container in
`build-receiver.yaml`.

D6 — Retention/health/stats per 290g/h: prune keeps its SQL
shape; WAL bookkeeping drops for `ANALYZE runs`;
`quick_check` → table-count probe; `freelist_count` →
`n_dead_tup` on `runs`; `FileBytes` →
`pg_database_size(current_database())`.

## Work plan

1. Driver + pool swap (D1) behind the existing
   `database/sql` surface; migrations port (D2).
2. Migration runner with the advisory lock (290j).
3. backup.go → `pg_dump --format=custom` + pruner +
   CronJob example (290f).
4. retention.go / health.go / meta.go rewrites (D6).
5. docker-compose.yml + `make dev-db` / `make dev` +
   READMEs (290d).
6. K8s: deployment env + init container, `boop-db-url`
   ExternalSecret, new `chart/boop-db` (D4), receiver
   Dockerfile → `distroless/base-debian12` + digest pin
   (290i).
7. Test fixture rewrite (D5) + CI service container.
8. Drop SQLite (290l): go.mod, store_db.go, .gitignore
   `*.db`, main.go smoke against Postgres.
9. Docs (receiver.md data-layer section, operations.md
   backup/retention, deployment.md) + verify + land.

## Build order & commands

```
docker compose up -d db
BOOP_DATABASE_URL=postgres://boop:boop@localhost:5432/boop \
  go test ./internal/store/... -race
make dev   # receiver up, migrations applied, /api/* serves
# smoke: tenant + run + feedback round-trip in main.go's smoke test
# k8s: init container log shows the schema_migrations count
#      backup CronJob produces a .dump artifact
```

## Exit criterion mapping

- `make dev` end-to-end → steps 5 + 1.
- Smoke round-trip (tenant/run/feedback) → 290l's main.go
  smoke.
- K8s image + init container + CronJob → D4 + 290f.
- CI service container + zero SQLite → D5 + step 8.

## Doc & CI touchpoints

- docs/development.md: the prereq gains Docker +
  `make dev-db`.
- docs/deployment.md + docs/operations.md: backup and
  retention rewrites.
- docs/secrets.md: `boop-db-url` key.
- apps/receiver/README.md + repo README: quickstart.
- tickets README: land BOOP-47.

## Risks / open questions

- **One-way door** (the ticket's Note): the two-week
  portable-SQL window (D3) is the plan's commitment; the
  291/292 JSONB work starts only after it elapses.
- `-race` schema churn in CI — serialize schema creation,
  parallelize within (D5).
- The backup CronJob is documented-but-unwired today; this
  ticket updates its example without wiring it (unchanged
  scope).

## Effort

3–4 days: driver + migrations 1d, backup/retention/health
0.5d, dev + k8s + chart 0.5d, test infra + CI 0.5d, drop
SQLite + smoke 0.5d, docs 0.25d.
