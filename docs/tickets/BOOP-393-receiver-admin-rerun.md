# BOOP-393: receiver + web-admin — admin rerun control

## Status

Landed with the operations-visibility wave (`ff8d942`, one squashed wave commit; review fix-ups `056c9c7`, `636e656`). Exit-criterion verification: not recorded.


## Goal

Rerun exists as `POST /api/runs/{id}/rerun` — gated only by the
**legacy shared-secret** `RUNNER_TOKEN` (`rerun.go:191-196`), a
pre-BOOP-213 auth model kept alive solely because this endpoint
cannot anchor on a Job token (there is no Job yet — the call mints
one). Every admin surface moved behind
`RequireSession(RequirePlatformAdmin(...))` in BOOP-325; rerun is
the straggler, and the admin UI has no rerun button at all. This
ticket gives rerun the platform auth model and puts the control on
the run-detail page.

## Scope

### 1. Split the core out of the handler

Precedent: BOOP-274 pulled `submitJobCore` out of `submitJob` so two
entry points share one write-free core. Same move here —
`rerunCore(ctx, prior, actor, confirm, reason)` owning: body-hash
dedup, lineage mint (`parent_run_id`), Job creation, the audit row.
`Rerun` (legacy token) and the new admin route both call it.

### 2. `POST /api/admin/runs/{id}/rerun`

```go
mux.HandleFunc("POST /api/admin/runs/{id}/rerun", enforceJSONAccept(
    authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRerun))))
```

- Body: `{ confirm: true, reason: string }` — same shape, same
  400s (`confirm: true required`, reason required). The reason is
  load-bearing: it is what the audit row records.
- Audit actor: the admin's session `sub` (the OIDC subject), not a
  token SHA prefix — the legacy path's SHA-of-token actor shape
  stays only on the legacy route until BOOP-395 removes it.
- `in_flight` 409 refusal preserved verbatim (rerun.go's stuck-pending
  guard).

### 3. web-admin control

Run-detail page (BOOP-384): a Rerun button with the two-step inline
confirm pattern (`danger-zone.tsx:57-104`) + a required-reason
input (empty reason disables the confirm button — mirror the
offboard type-to-confirm discipline, `:156-192`). On 409, surface
the receiver's reason text, not a generic failure.

### 4. `openapi.yaml` + codegen + typed wrapper

`adminRerunRun` in the spec and `packages/api-client`, same commit.

## Non-goals

- No removal of the legacy route in this ticket — BOOP-395 owns the
  cutover, and it needs the CLI migration decided first.
- No batch rerun, no "rerun all failed from yesterday" — one run,
  one reason, one audit row.
- No parameter changes on rerun (no model override, no lens
  selection) — a rerun replays the same inputs; that is its
  meaning.

## Acceptance

- Admin session + confirm + reason → new run row with
  `parent_run_id` set, a Job submitted, audit row `rerun.create`
  with the admin sub as actor.
- `confirm: false` / missing reason → 400; in-flight run → 409;
  non-admin → 403.
- The legacy token route still works (verified by its existing
  tests) and shares the core with the new route — one code path,
  two gates.
- api-drift green; `make -C apps/receiver test && make vet` green;
  Playwright covers the confirm flow against the mock receiver.

## Effort

~280 lines: ~120 core split + route, ~90 UI, ~40 spec, ~30 tests.

## Related

- BOOP-395 — the cutover that removes the legacy gate
- BOOP-274 — the `submitJobCore` precedent
- BOOP-384 — the page hosting the control
- `danger-zone.tsx` — the confirm pattern
