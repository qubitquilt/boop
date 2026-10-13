# BOOP-326: receiver — TenantRuns returns 400 on an unparseable ?limit

## Status

Landed on the `wave-1-api-completion` branch (`16b1e32`, PR #245). Exit-criterion verification: not recorded.


## Goal

Make `GET /api/tenants/{id}/runs` query-param validation uniform:
`?from`/`?to` that fail RFC3339 parsing already return 400;
`?limit` that fails `strconv.Atoi` is silently dropped and the
caller gets the default page as if they had asked for it.

## Background

The 2026-09-17 Boop review of qubitquilt/boop#233 flagged the
asymmetry in `TenantRuns` (`internal/webhook/tenant_api.go`):

```go
if s := r.URL.Query().Get("limit"); s != "" {
    if n, err := strconv.Atoi(s); err == nil {
        f.Limit = n
    }
}
```

`?limit=abc` (or `0` / negative) is dropped, the store filter
applies its 50-row default, and a caller with a typo'd limit reads
the truncated page as their requested page size. `?status` passes
through unvalidated to the store filter as well.

## Scope

1. `?limit` present but unparseable → 400 naming the field
   (same field+reason shape the tenant-config API uses).
2. `?limit` parseable but <= 0 → 400.
3. `?status` validated against the filter's known set (whatever
   `store` accepts today); unknown value → 400 rather than an
   empty result set.
4. Absent params keep today's defaults.

## Non-goals

- No pagination-model change (keyset cursor stays).
- No change to `?from`/`?to` behavior (already 400s).

## Acceptance

- `?limit=abc` → 400 with the field named; `?limit=0` → 400;
  absent limit → default page size.
- `?status=bogus` → 400; a valid status filters as today.
- `go test ./internal/webhook/...` covers each branch.
