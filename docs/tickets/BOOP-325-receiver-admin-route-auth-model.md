# BOOP-325: receiver — unify the /api/admin/ auth model and refresh the stale RBAC comments

## Status

Landed on the `wave-1-api-completion` branch (`16b1e32`, PR #245). Exit-criterion verification: not recorded.


## Goal

One auth model per route under `/api/admin/*`, and no comment
calling the landed RBAC gate "the future". Today the prefix
carries two incompatible gates, so a consumer cannot infer the
model from the path.

## Background

The 2026-09-17 Boop review of qubitquilt/boop#233 (the docs-sync
pass at `410c0e9`, fixes landed as `96d26ac`) flagged the split:

- `GET /api/admin/metrics` (`main.go`) wraps
  `RequireSession(RequirePlatformAdmin(...))` — a dashboard
  session holding the `platform_admin` claim.
- `POST /api/admin/tenants/{id}/repos` (`main.go`) registers bare
  and is gated in-handler by the per-Job HMAC token
  (`onboarding.go`, the BOOP-213 token) — a `BOOP_JOB_TOKEN_SECRET`
  holder can provision tenant repos while a dashboard session
  holder gets 401 on the metrics route next door.

Both comments predate their landing and still describe the RBAC
gate as pending: the onboarding route comment calls the
platform-admin middleware "the future replacement", and the
main.go route comment says BOOP-251 will replace the token gate
"once the dashboard identity layer lands" — both landed.

## Scope

1. Decide the target gate for `POST /api/admin/tenants/{id}/repos`:
   - Migrate onto `RequireSession(RequirePlatformAdmin(...))` if
     the only callers are operator-driven (dashboard, CLI,
     curl-with-session); or
   - Move the route out of `/api/admin/` (e.g.
     `/api/internal/...` alongside the completion callback) if the
     per-Job token is load-bearing for a machine caller.
2. Refresh the two stale comments (onboarding.go, main.go) to
   describe the landed model.
3. Update the BOOP-251 RBAC matrix landed-delta note to the final
   state.

## Non-goals

- No change to the per-Job token contract itself (BOOP-213).
- No change to the completion callback
  (`/api/internal/onboarding/.../complete`), which keeps its own
  token gate.

## Acceptance

- Every route under `/api/admin/*` enforces the same
  session + platform-admin gate (or the token-gated route no
  longer sits under the prefix).
- `grep -rn "future replacement\|BOOP-251 will replace" apps/receiver`
  returns nothing.
- The receiver route inventory in `docs/receiver.md` and the
  BOOP-251 matrix agree with the registered handlers.

## Related

- 2026-09-17 Boop review of qubitquilt/boop#233 (this ticket's
  trigger).
- BOOP-251 (the landed RBAC middlewares), BOOP-214e (the landed
  repos-provisioning route).
