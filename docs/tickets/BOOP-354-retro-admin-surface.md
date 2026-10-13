# BOOP-354: api + receiver + web-admin + cli — retrospective admin surface

## Status

Landed with the retrospective wave (`f426c63`). Exit-criterion verification: not recorded. The wave's rubric is unmeasured (BOOP-346; BOOP-429 runs the gate) and the sampler ships disabled.


## Goal

Make the stored retrospectives readable: an admin list, the theme rollup, and a console page that **refuses to lie about what the sample supports**.

The refusal is the point. With a 60/15/10/10/5 quota, an unweighted aggregate across all retrospectives is meaningless — `run_failed` runs are 5% of the sample and 100% failures. An admin page that shows one big number is worse than no page, because it invites a decision.

## Scope

### 1. `apps/api/openapi.yaml`

Follow the flags pair as the template (`openapi.yaml:1301-1348`):

| Path | Ops |
|---|---|
| `/api/admin/retrospectives` | `listAdminRetrospectives` — `?stratum=&status=&tenant_id=&from=&to=&cursor=&limit=` |
| `/api/admin/retrospectives/{id}` | `getAdminRetrospective` — retrospective + its observations |
| `/api/admin/retro-themes` | `listAdminRetroThemes` — `?subsystem=&since=&min_occurrences=` |

Every op declares `operationId` (drift-check granularity), `security: [{ boopSession: [] }]`, and 200/403/503. Component schemas: `AdminRetrospectivesResponse`, `AdminRetrospective`, `RetroObservation`, `AdminRetroThemesResponse`, `RetroTheme`. Enumerate `stratum`, `status`, `subsystem`, `severity` in their `description`s — `redocly.yaml` does not enforce closed enums, so the spec text is the only place a caller learns the allowed values.

Add a `retro` tag.

Then, both targets, and CI will fail if either is skipped:

```sh
cd apps/receiver    && make api-gen    # → internal/api/types.gen.go
cd packages/api-client && make api-gen # → src/types.gen.ts
cd packages/api-client && make lint    # zero errors
```

### 2. `internal/webhook/admin_retrospectives.go` + routes

```go
mux.HandleFunc("GET /api/admin/retrospectives", enforceJSONAccept(
    authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRetrospectivesList))))
mux.HandleFunc("GET /api/admin/retrospectives/{id}", enforceJSONAccept(
    authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRetrospectiveGet))))
mux.HandleFunc("GET /api/admin/retro-themes", enforceJSONAccept(
    authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRetroThemesList))))
```

Handler shape from `admin_settings.go:63`: `h.store == nil` → 503, `context.WithTimeout(r.Context(), storeQueryTimeout)`, store error → 500, `writeJSON`.

**Three behaviors worth writing down because they are the anti-misreading guards:**

1. **`?stratum=` is required on any aggregate.** A request for `/api/admin/retro-themes` with no `subsystem` and no `min_occurrences` returns **400**, not everything. Forcing a filter at the API makes the unweighted read impossible to do by accident.
2. **The list response carries `sampled_runs_by_stratum`** alongside the page. Without it the reader has to guess what the current quota produced, and a quota change silently reinterprets every prior number.
3. **`population_claim_supported` is a boolean, and it is only true for `baseline`.** Any response that would let a caller make a platform-wide claim from a non-baseline stratum sets it false, and the UI renders the population numbers only when it is true.

### 3. `apps/web-admin/src/app/retrospectives/`

Mirror `settings/feature-flags/` exactly:

| File | Role |
|---|---|
| `page.tsx` | thin server wrapper |
| `retrospectives-inner.tsx` | `"use client"`, `useAdminApi()` + `useApiData`, `@boop/ui` `Surface` / `DataTable` / `Button` |

Types come from the generated file, never hand-written:

```tsx
import type { components } from "@boop/api-client";
type RetroResponse = components["schemas"]["AdminRetrospectivesResponse"];
```

Plus, outside the folder:

- `admin-shell.tsx` — `SECTIONS` entry, `activeKeyFor` branch, `NavIcon` case + union member
- `admin-topbar.tsx` — `pageMeta` breadcrumb
- `settings/page.tsx` — a link card
- `e2e/mock-receiver.mjs` — the three routes mirrored

Three tabs:

- **Runs** — one row per retrospective: PR, stratum, status, findings, TP/FP/mismatch, observations, cost, model, duration. `stratum` is the leftmost column, always visible, and it is a filter, not decoration.
- **Themes** — `retro_themes` ordered by `occurrences DESC`. Each row shows occurrences, distinct runs, severity spread, and the sample claim. Clicking a signature filters Runs to retrospectives carrying it.
- **Stratum health** — per-stratum `succeeded / failed / skipped` plus mean cost and duration, over the current window. This is where the retro's own reliability shows up.

The page must show, above the numbers: the current `window_seed` and quota split, and a line stating that only `baseline` supports a population claim. That line is the feature working.

### 4. `apps/cli`

`boop retros list|get|themes` — new `cmd/boop/retro.go`, a `case "retros":` in `run()` (`main.go:145`), client methods in `internal/client/client.go`, types in `internal/api/types.go`, a renderer case in `render.go`.

`render.Render` ends in `default: return fmt.Errorf("render: unsupported type %T", tv)` (`render.go:70`) — a missing case **fails loud**, which is the intended development-time guard. Add it in the same commit as the client method.

Follow `cmdRunsRerun` (`main.go:409`) for shape: `--json` works positionally via the pre-scan at `main.go:90`, subcommand flags go in a `flag.NewFlagSet` with `SetOutput(io.Discard)`.

No mutating `retros` command in this ticket. The runner-path Job is the only producer, and BOOP-355 adds re-run if it is needed.

## Non-goals

- **No tenant-facing surface.** Retrospectives are platform data. A tenant learns how their review performed through the run-detail findings and feedback tabs, not here.
- No POST/PATCH/DELETE on retrospectives. This surface is read-only by construction.
- No CSV export on this page. `/api/admin/audit` has it; if a theme rollup needs it, add it then rather than speculatively.
- No `retro_themes` free-text search. `signature` and `subsystem` filters cover the actual access pattern.

## Acceptance

- `make api-gen` run in both targets with no drift; `make lint` reports zero errors.
- `GET /api/admin/retro-themes` with no filter returns **400**.
- `GET /api/admin/retro-themes?subsystem=kill_filter` returns themes scoped to that subsystem.
- A non-admin session gets 403 on all three; a valid admin session gets 200.
- `sampled_runs_by_stratum` and `population_claim_supported` are present on every list response.
- `population_claim_supported` is false when `stratum != baseline`.
- The console page renders all three tabs and a run with `status=failed` is visibly distinct from `skipped`.
- `boop retros list --json` emits valid JSON; `boop retros themes` renders a table; an unknown subcommand prints usage and exits non-zero.
- `e2e/mock-receiver.mjs` serves all three routes and the Playwright admin suite passes.

## Effort

~400 lines: ~120 spec + generated, ~150 handlers, ~250 web, ~80 CLI.

## Related

- BOOP-349 — the tables this reads
- BOOP-353 — the write path
- BOOP-350 — the quota split and `window_seed` this surfaces
- `apps/api/README.md:74` — the documented "adding an endpoint" checklist this follows
- `apps/web-admin/src/app/settings/feature-flags/` — the page template