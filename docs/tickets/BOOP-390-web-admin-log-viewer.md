# BOOP-390: web-admin — log viewer, live tail, polling hook

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

Run detail (BOOP-384) is a snapshot. This ticket makes it watchable:
a persisted-log viewer for terminal runs, a live tail + live stage
progress for running ones, and the polling/streaming primitives
web-admin currently lacks entirely — there is no SSE, no
`EventSource`, and no interval hook anywhere in the app
(`use-api-data.tsx:10-46` is fetch-on-mount).

## Scope

### 1. `usePolling` hook (`src/lib/use-polling.ts`)

Port web-tenant's self-scheduling tick pattern
(`apps/web-tenant/src/app/signup/done/page.tsx:107-134`) — it is the
repo's proven shape:

- self-scheduling `await fetch → setTimeout(tick)` (no stacking)
- hard deadline via a `useRef` start time
- error backoff (2× interval)
- `AbortController` + cancelled flag on cleanup
- pauses when the document is hidden (`document.visibilityState`)
  — an admin console left open should not poll all day

API: `usePolling(path | null, { intervalMs, maxMs })` returning the
`useApiData` shape plus `lastChecked`. `path === null` means idle,
same sentinel convention as `useApiData`.

### 2. Log viewer (`/runs/[id]` logs section)

- **Terminal run**: fetch `adminRunGetLogs` → download the artifact
  bytes from the presigned URL in-browser → parse JSONL → render.
  Line table: timestamp-less (the runner's lines carry `level`,
  `stage`, `msg`, `pr`, `sha` + extras), filterable by stage and
  level, ERROR lines highlighted. Cap render at the last 2,000
  lines with a "load earlier" affordance — this is an investigation
  view, not a scrollback reimplementation.
- **Running run**: `EventSource` on
  `/api/admin/runs/{id}/logs/stream` appending lines; auto-fallback
  to the polling tail endpoint shape if EventSource errors twice
  (the receiver stream closes with `event: end` on Job completion →
  switch to the artifact path automatically).
- Non-JSON lines (K8s probe noise, panic text) render verbatim in a
  distinct style — never drop lines silently.

### 3. Live run detail

While `status === "running"`, `usePolling` refreshes the run detail
every 5s: stage waterfall grows, heartbeat age shows
(`last_heartbeat_at` older than 90s renders a "stalled?" badge —
the runner beats every 30s, QUB-109), cost ticks up. On transition
to terminal, polling stops and the log source swaps to the
artifact.

### 4. Stuck-run affordance

A run whose heartbeat is stale renders the badge **and** a link to
the System page (BOOP-392) — the operator path is "one bad run" →
"are there others?".

## Non-goals

- No virtualized log renderer (no 100k-line canvas tables) — the
  2k-line cap keeps DOM bounded; revisit only if operators hit it
  routinely.
- No log download button beyond the presigned-URL link (the browser
  handles it).
- No reuse of this hook for other pages yet — land it on run
  detail; adopt elsewhere when a page needs it.

## Acceptance

- Terminal run: log viewer renders parsed lines, stage/level filters
  work, ERROR rows stand out.
- Running run (mock receiver + mocked stream): lines arrive live,
  `event: end` flips the UI to artifact mode without a manual
  reload.
- Heartbeat-age badge appears for a fixture run with a stale
  heartbeat and links to /system.
- `pnpm --filter @boop/web-admin lint` + test green; Playwright
  covers the artifact path and the fallback (not a real SSE server).

## Effort

~550 lines: ~120 hook, ~280 log viewer, ~150 live detail wiring.

## Related

- BOOP-384 — the page this extends
- BOOP-388 / BOOP-389 — the two log sources
- web-tenant `signup/done/page.tsx` — the polling pattern being
  ported
- BOOP-392 — the stuck-run rollup the badge links to
