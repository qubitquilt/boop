# BOOP-364: store — stop `UpsertTenant` from moving `paused`

## Status

Landed on `brave-toucan` (`2dd3a1b`), merged to main via PR #377 (`06dc000`). Exit-criterion verification: not recorded.


## Goal

Make `paused` writable only through `PauseTenant`, so an
install webhook can never silently reactivate a tenant an
operator deactivated.

**This is a prerequisite for BOOP-365.** BOOP-365 provisions
every new signup as a deactivated tenant; without this fix a
re-install flips that flag back within a day.

## Background

`UpsertTenant`'s conflict clause guards the four credential
columns with `COALESCE` and explains why in a long comment
(`store/tenants.go:163-181`): stock GitHub's `updated`
install events carry no credential fields, and an unguarded
rewrite "would 401 every delivery for that tenant afterwards."

`paused` has no such guard:

```sql
ON CONFLICT(id) DO UPDATE SET
    ...
    paused = excluded.paused,
```

The INSERT path is fine — it writes the struct's value. The
problem is every subsequent write. `onboardTenantFromInstallation`
builds its `store.Tenant` at `installation.go:408-431` and
never sets `Paused`, so the field is the Go zero value and
`boolToInt` renders it as `0`.

`installation.updated` is not an edge case. GitHub delivers it
whenever someone re-visits the App's install screen or changes
their repo selection (`parseInstallation` handles
`"created"` and `"updated"` identically,
`installation.go:196-199`), and it routes through
`handleLegacyInstallation` → `onboardTenantFromInstallation`
→ `UpsertTenant`.

So today, on a live system: an operator pauses a tenant from
the admin console, that tenant touches their GitHub App
settings, and the pause is gone. No audit row, no log line —
`tenant.resume` never ran. It fails in both directions, which
is why it has survived: nothing in the current UI produces a
paused tenant often enough to notice.

## Scope

1. Remove `paused = excluded.paused` from the `UpsertTenant`
   conflict clause (`store/tenants.go:188`). The column stays
   in the INSERT column list so a brand-new row still gets
   its explicit value.
2. Confirm the two seeding paths do not depend on the
   upsert writing the column. `main.go:1011`
   (`seedHomelabTenant`) and `main.go:1219` both build a
   `store.Tenant` literal without `Paused`, so both land as
   `0` / active either way — no behaviour change.
3. Note the contract in the `UpsertTenant` doc comment: the
   mutable set no longer includes `paused`, and `PauseTenant`
   (`store/tenants.go:385`) is its only writer.

## Why not COALESCE

`paused` is not a credential, so the "empty means no change"
trick does not apply — a `bool` cannot be `NULL`, and
"unset" is indistinguishable from "explicitly false." The
honest fix is to exclude the column from the conflict clause.
The alternative (a `*bool`) buys nothing here and would push
a nullable column into every call site.

## Non-goals

- No change to `PauseTenant` itself.
- No change to the `OffboardTenant` write guard
  (`store/tenants.go:718-722`), which sets `paused = 1` in
  the same statement and is correct to do so.
- No audit of every other unguarded column in the clause.
  `display_name`, `plan`, the quota columns and
  `allowed_cli_client_ids` are all deliberately
  operator-overridable; `paused` is the one that is a
  gate rather than a setting.

## Acceptance

- A tenant paused via `PauseTenant(ctx, id, true)` that then
  receives an `installation.updated` webhook is still
  `paused = true` afterwards.
- The same tenant receiving `installation.created` (a
  genuine re-install) is still paused.
- `seedHomelabTenant` still produces an unpaused tenant.
- A new tenant created through `UpsertTenant` with
  `Paused: true` is paused on insert.
- `make -C apps/receiver test` passes.

## Risk

Low, and bounded by the seeding check in item 2. The blast
radius is "who can write `paused`", which after this change
is one function.

## Related

- BOOP-241 — the installation path that re-upserts the row.
- BOOP-275g — the pause/resume endpoints whose write this
  makes exclusive.
- BOOP-365 — depends on this.