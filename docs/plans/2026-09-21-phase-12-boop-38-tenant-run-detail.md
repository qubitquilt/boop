# Plan: BOOP-38 — web-tenant: run detail

Date: 2026-09-21 · Status: draft · Phase 12 · Ticket:
[BOOP-38](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/uvmtwzf7sbqjx79eusa35zj3)
(stack slot 33; depends on BOOP-37, BOOP-35). Wave plans:
[279](./2026-09-21-phase-11-boop-36-admin-auth-tenants.md)
· [280](./2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md)
· [282](./2026-09-21-phase-12-boop-39-tenant-settings-config.md)
· [283](./2026-09-21-phase-12-boop-40-tenant-settings-infra.md)
· [284](./2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md)
· [285](./2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md)
· [286](./2026-09-21-phase-11-boop-43-admin-tenant-detail.md)
· [287](./2026-09-21-phase-11-boop-44-admin-platform-views.md).

## Goal (ticket, restated)

The deepest tenant screen: run detail with tabs — summary,
findings, telemetry, artifacts, feedback, history. Exit
criterion: a member opens a seeded run, every tab renders,
the feedback form posts and the row appears, and clicking
an artifact downloads the bytes through a presigned URL.

## Current state

The spec supports most of this screen; three read paths the
ticket names do not exist yet — all three are plain store
reads, since the receiver's SQLite already holds the data
(v15: `runs`, `findings`, telemetry):

| Ticket wants                        | Spec today         | Gap                             |
| ----------------------------------- | ------------------ | ------------------------------- |
| `GET .../runs/{runID}` (header bar) | only the runs list | add single-run GET              |
| findings table                      | none               | add `.../runs/{runID}/findings` |
| `GET .../runs/{runID}/telemetry`    | none               | add per-run telemetry GET       |

Existing and usable: `listTenantRunArtifacts` +
`presignTenantArtifactDownload` (5-min TTL), `recordTenantFeedback`

- `listTenantRunFeedback`, `listTenantRuns` (history via
  filtering, below).

## Decisions

D1 — Three small receiver + spec additions land in this
ticket (all member-gated, all store reads):

- `GET /api/tenants/{id}/runs/{runID}` → `TenantRun`
  (schema exists).
- `GET /api/tenants/{id}/runs/{runID}/findings` → new
  `FindingsResponse`: rows mirroring the `findings` store
  table columns (pk, stable id, path, line, severity, lens,
  rationale, posted/rejected state) — confirm exact columns
  in `migrations.go` at implementation.
- `GET /api/tenants/{id}/runs/{runID}/telemetry` → new
  `RunTelemetryResponse`: per-stage token counts, prompt vs
  completion split, cache-hit ratio — mirroring the
  aggregation the runner POSTs (see the telemetry store
  helpers landed with BOOP-19/BOOP-31).

D2 — History tab derives from the runs list, no new
endpoint: fetch `listTenantRuns?owner=&repo=` for the same
PR, order by `started_at`; the current run's neighbours are
parent (earlier) and superseded-by (later). `review_number`
disambiguates re-reviews.

D3 — Summary tab: the final review lives on GitHub, not in
the API. The tab deep-links to the PR comment and, when the
narrate-stage `response` artifact exists, renders it
(presign + markdown) beside the link. No new summary
endpoint; the GitHub comment stays the canonical copy.

D4 — Artifacts tab: `listTenantRunArtifacts` renders the
five kinds (`prompt, response, diff, tool_invocation,
telemetry`) with size + sha256 (truncated) + uploaded
state. Click → `presignTenantArtifactDownload` → open the
URL (5-min TTL noted in the UI). No streaming proxy; the
presigned URL hits RustFS directly.

D5 — Feedback tab: `listTenantRunFeedback` + the BOOP-35
`<FeedbackForm>`; `onSubmit` maps to `recordTenantFeedback`
(`FeedbackRequest`), then prepends the created row. Server
422s (cross-run finding_pk) surface through
`BoopApiError.param`.

D6 — Tabs are server components for the reads, one client
component each for artifacts (click-to-presign) and
feedback (form). Per the ticket's file list, each tab is
its own module under `runs/[id]/`.

## Work plan

1. Receiver: three store-read endpoints (D1) + spec
   additions (+ `api-drift` clean).
2. `tenant.ts`: `getTenantRun`, `listTenantRunFindings`,
   `getTenantRunTelemetry` wrappers.
3. Header bar + tab shell (`page.tsx`): PR title, branch,
   author, `<RunStatusBadge>`, model, cost, started/ended.
4. Findings tab (D1 findings shape → table: lens, severity,
   path:line, rationale, posted state; GitHub link per
   posted row when the comment anchor is derivable).
5. Telemetry tab (per-stage table + cost split + cache
   ratio).
6. Artifacts tab (D4).
7. Feedback tab (D5).
8. History tab (D2).
9. Summary tab (D3).
10. Verify + docs.

## Build order & commands

```
make -C apps/receiver test
make -C packages/api-client api-drift
pnpm typecheck && pnpm lint && pnpm test
pnpm --filter @boop/web-tenant dev
# manual: open a seeded run → six tabs render
# manual: post feedback → row appears; artifact click → download
```

## Exit criterion mapping

- Every tab renders on a seeded run → tabs 3–9.
- Feedback posts and appears → D5.
- Artifact click downloads bytes → D4 presign flow.

## Doc & CI touchpoints

- docs/receiver.md: the three new read endpoints.
- docs/product.md: run-detail screen mention (if the
  screen inventory lives there).
- tickets README: land BOOP-38.

## Risks / open questions

- Findings columns must match the store's actual shape —
  read `migrations.go`'s findings block before writing the
  schema (the feedback flow already validates `pk`, so the
  table is the source of truth).
- Telemetry aggregation granularity (per-stage vs per-call)
  depends on what the runner POSTs today; mirror the
  existing store helpers rather than inventing a shape.
- The GitHub anchor link for posted findings needs the
  comment id, which the store may not keep — if absent,
  link to the PR thread instead (not the inline anchor).

## Effort

2–2.5 days: receiver endpoints + spec 0.5d, header + shell
0.5d, findings + telemetry 0.5d, artifacts + feedback 0.5d,
history + summary 0.25d, verify + docs 0.25d.
