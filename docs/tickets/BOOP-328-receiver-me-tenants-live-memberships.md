# BOOP-328: receiver — /api/me/tenants serves live memberships, not the mint-time claim

## Status

Landed on the `wave-1-api-completion` branch (`16b1e32`, PR #245). Exit-criterion verification: not recorded.


## Goal

`GET /api/me/tenants` should answer "tenants the caller belongs
to" from the store, not from the JWT's mint-time `tenants[]`
snapshot. The endpoint is the TenantSwitcher's data source; a
switcher built on the snapshot can never see the caller's other
tenants.

## Background

The 2026-09-17 Boop review of qubitquilt/boop#233 raised this
(the finding was format-rejected for a missing pin; the substance
verifies against the code). `MeTenants`
(`internal/auth/session.go`) returns `claims.Tenants`, and both
mint paths — `SessionManager.Mint` and the install webhook's
`X-Boop-Session-Setup` — stamp exactly one tenant entry (the
tenant whose OAuth flow or install produced the session). A
member of tenants A and B who logs in via A's OAuth flow gets
`[{A, role}]` for the life of the token; a role change
(admin→member) reaches the endpoint only at the refresh-on-use
window (≤6h).

The same release deliberately distrusts this claim for
authorization: `RequireTenantRole` resolves the role from the
store because "the JWT's tenants claim is a mint-time snapshot".
Serving the snapshot as the switcher's source of truth
re-introduces exactly that staleness one layer up. Consumers:
BOOP-280b's TenantSwitcher and BOOP-289's CLI tenant resolution
(both re-fetch `/api/me/tenants` on page load / unknown slug).
`store.ListMemberships(ctx, userID)` exists for exactly this
lookup.

## Scope

1. `MeTenants` resolves `Store.ListMemberships(ctx, userID)`
   after `RequireSession`, projects to the same lightweight
   `{id, role}` shape, and returns that.
2. Reuse the `RequireTenantRole` LRU (60s, keyed by
   `(user_id, tenant_id)`) or add a user-keyed variant so the
   per-page-load fetch stays cheap.
3. `/api/me` is unchanged — it stays the verified-claims echo.
4. Keep the 200-with-empty-array shape for no memberships (the
   switcher's no-tenant empty state depends on it).

## Non-goals

- No change to the claim shape or mint logic (BOOP-250).
- No change to `RequireTenantRole`'s store-first authorization.

## Acceptance

- A fixture user with memberships in two tenants sees both rows
  immediately after mint (today: only the mint tenant).
- A role change in the store reflects within the cache TTL.
- `claims.Tenants` with zero entries + store memberships → the
  store wins; no memberships anywhere → 200 `[]`.
