# BOOP-383: receiver — global admin runs API

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

Give the platform admin a session-gated, cross-tenant view of every
run. Today the only global run reads are `GET /api/runs` /
`GET /api/runs/{id}` (`main.go:741-744`), which carry no auth at all —
the auth comment on `runs_get.go:9-13` calls them "open within the
cluster", but web-admin's same-origin `/api/*` proxy
(`next.config.mjs:15-17`) forwards them straight through, so they are
reachable unauthenticated from the admin origin today. The admin UI
must not build on that surface, and the single-run GET exposes only
run + telemetry — stages, lens telemetry, artifacts, and lineage have
had **no read endpoint at all** since BOOP-288 removed the Go
dashboard (the store's `ListRunStages` comment at `stages.go:78`
still points at a dashboard that no longer exists).

## Scope

### 1. Store additions (`internal/store/runs.go`)

`ListRunsWithTelemetry` (`runs.go:577`) exists but its filter
(`ListRunsFilter`) has no tenant dimension. Add:

- `TenantID` to `ListRunsFilter` (exact match on `runs.tenant_id`,
  which v2 stamped on every row; NULL for legacy rows — a
  `tenant_id = ''` filter must exclude them, not match them).
- `ListRunsWithTelemetry` returns `store.Run` embedded in the page
  rows, and `Run` already carries `TenantID`
  (`runs.go:73`) — no response-shape change needed on the store side.

### 2. `apps/api/openapi.yaml`

| Path | Ops |
|---|---|
| `/api/admin/runs` | `listAdminRuns` — `?tenant=&owner=&repo=&status=&from=&to=&cursor=&limit=` |
| `/api/admin/runs/{id}` | `getAdminRun` — run + telemetry + stages + lens_telemetry + artifacts + lineage |

Every op: `operationId`, `security: [{ boopSession: [] }]`,
200/400/403/503. Component schemas: `AdminRunsResponse`,
`AdminRunWithDiagnostics`, `RunStage`, `LensTelemetryRow`,
`Artifact`. Enumerate `status` (`pending|running|succeeded|failed`)
in the description — redocly does not enforce closed enums, so the
spec text is the only documented contract.

Then regenerate both targets in the same commit (CI drift gate):

```sh
cd apps/receiver    && make api-gen    # → internal/api/types.gen.go
cd packages/api-client && make api-gen # → src/types.gen.ts
```

### 3. `internal/webhook/admin_runs.go` + routes

```go
mux.HandleFunc("GET /api/admin/runs", enforceJSONAccept(
    authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunsList))))
mux.HandleFunc("GET /api/admin/runs/{id}", enforceJSONAccept(
    authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunGet))))
```

`AdminRunsList` mirrors `ListRuns` (`runs_get.go:127-185`): same
query-string keys, same keyset cursor, same limit clamp (1..200,
default 50), same `RunWithTelemetry` join (SP-006 — no N+1). The
response adds `tenant_id` per row (already on the run struct).

`AdminRunGet` is the aggregation the old dashboard used to render,
assembled from existing store reads — **no new store queries except
the tenant filter above**:

- `GetRun` + `GetTelemetry` (as today, `runs_get.go:208-222`)
- `ListRunStages(runID)` (`stages.go:91`) — receiver-stamped clock;
  the `meta` blob passes through as an opaque JSON string
- lens telemetry rows for the run (`lens_telemetry.go`)
- `ListArtifacts(runID)` (`artifacts.go:86`) — ids, kinds, sizes,
  sha256; **no presigned URLs here** (the download flow is BOOP-378's
  by-id shape; this ticket lists only)
- lineage: `parent_run_id` / `superseded_by_id` are already on the
  run row; one extra `GetRun` each when set (a run has at most one
  parent and one successor — no recursive walk)

### 4. Typed wrappers

`packages/api-client/src/admin.ts` / `client.ts`: `adminRunsList`,
`adminRunGet`. Types from `types.gen.ts`, never hand-written.

## Non-goals

- No logs, no live output (BOOP-388/389), no run_stats
  (BOOP-385), no write controls (BOOP-393/394).
- No web UI (BOOP-384).
- Do not touch the ungated legacy routes — that is BOOP-395 and it
  needs a maintainer decision first.
- No pagination beyond the keyset cursor. web-admin's DataTable
  paginates client-side over fetched pages; the endpoint stays
  keyset (repo convention).

## Acceptance

- Non-admin session → 403 on both routes; valid admin session → 200.
- `?tenant=<id>` filters to that tenant's runs; a legacy run
  (`tenant_id IS NULL`) never matches any tenant filter.
- `GET /api/admin/runs/{id}` for a run with stages returns the stage
  rows ordered by `started_at`, with `duration_ms` on ended stages.
- A run with lens rows returns one row per lens (UNIQUE(run_id,
  lens)); a run without any returns `[]`, never null.
- Cursor round-trip: page 2 resumes exactly after page 1's last row.
- `make api-gen` in both targets with no drift; redocly lint zero
  errors; `make -C apps/receiver test && make vet` green.

## Effort

~350 lines: ~60 store, ~80 spec + generated, ~120 handlers, ~40
wrappers, ~50 tests.

## Related

- BOOP-384 — the UI this serves
- BOOP-395 — gating the legacy `/api/runs` surface this supersedes
- BOOP-286 — the thin-mirror rule (same handler, different gate)
- BOOP-288 — the ticket that removed the dashboard and orphaned
  `ListRunStages`
