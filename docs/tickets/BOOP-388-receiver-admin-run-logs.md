# BOOP-388: receiver — admin run-logs read surface

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

BOOP-387 gives terminal runs a persisted `logs` artifact. This ticket
gives the admin a session-gated way to reach it. Today the only
artifact reads are tenant-member-gated (`GET
/api/tenants/{id}/runs/{runID}/artifacts[...]`, BOOP-274d) and the
per-Job presign-get — platform admins have neither, and the admin
console cannot ask a tenant endpoint (admin sessions hold no tenant
membership by design).

## Scope

### 1. `GET /api/admin/runs/{id}/logs`

```go
mux.HandleFunc("GET /api/admin/runs/{id}/logs", enforceJSONAccept(
    authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunLogs))))
```

Response mirrors the tenant artifacts shape:

- `200` with `{ run_id, logs_url, size_bytes, sha256, recorded_at }`
  when a `logs` artifact exists — `logs_url` is a presigned GET with
  the standard 5-minute TTL (same `PresignGet` core the tenant
  download handler delegates to)
- `404` when the run is unknown **or** has no logs artifact (same
  404-not-403 rule as `assertRunInTenant` — do not let the caller
  probe run ids)
- `409` with `{ reason: "run_still_running" }` when the run is
  `running`/`pending` — the artifact is not uploaded yet; the UI
  should switch to BOOP-389's live stream. A 409 (not an empty 200)
  makes the state machine explicit instead of making the UI guess
  from a missing field.

### 2. `openapi.yaml` + codegen

`/api/admin/runs/{id}/logs` → `getAdminRunLogs`; component schemas
`AdminRunLogsResponse` (nullable `logs_url`) and the 409 body.
`make api-gen` both targets in the same commit.

### 3. Typed wrapper

`adminRunGetLogs` in `packages/api-client`.

## Non-goals

- No log server-side parsing/filtering — the artifact is fetched
  whole; filtering is a UI concern (BOOP-390).
- No streaming here. A follow-mode live tail is BOOP-389 with a
  different route and different timeouts.
- No tenant surface for logs yet — tenants keep their existing
  artifact list/download endpoints; if a tenant log view is wanted
  it is a separate decision (logs contain all-expert internal
  reasoning; exposing them tenant-side is a product question, not a
  given).

## Acceptance

- Admin session gets a valid presigned URL for a completed run with
  a logs artifact; the URL fetches the exact bytes that were
  uploaded (sha256 match).
- A run without the artifact → 404; a running run → 409 with the
  reason field; a non-admin → 403.
- api-drift green; `make -C apps/receiver test && make vet` green.

## Effort

~180 lines: ~90 handler, ~50 spec + generated, ~40 tests.

## Related

- BOOP-387 — the producer of the artifact
- BOOP-389 — the live stream for runs still in flight
- BOOP-274d (`tenant_artifacts.go`) — the shape + presign pattern
  this mirrors
- BOOP-378 — the by-id artifact download route; if it lands first,
  delegate to it instead of minting a second presign path
