# BOOP-378: receiver — artifact download by artifact id

## Status

Landed with the PR entity wave (PR #380; `ed428fd`). Exit-criterion verification: not recorded.


## Goal

Make "download selected" and "download all" expressible, by
keying the download on the artifact rather than on its kind.

## Background

`TenantArtifactsDownload` is keyed by **kind**, and it takes the
**first** artifact matching that kind:

```go
for _, a := range rows {
    if a.Kind == kind {
        s3Key = a.S3Key
        break
    }
}
```
(`internal/webhook/tenant_artifacts.go:145-151`)

The runner emits many artifacts per kind — `response` in
particular, one per LLM call stage (`lib/artifacts.ts:343-352`).
So downloading the second `response` artifact silently returns the
first one's bytes, and there is no way to name it. The artifacts
tab hides this today because it renders one Download button per
*row* while the endpoint resolves per *kind*.

## Scope

1. **New route** `GET /api/tenants/{id}/runs/{runID}/artifacts/{artifactID}/download`.
   Look the artifact up **by id**, re-assert tenancy on its run
   via `assertRunInTenant`, then presign that artifact's own
   `s3_key`.
2. **Keep the kind-keyed route.** `summary-tab.tsx` looks up the
   narrate artifact by kind today. Mark it deprecated in
   `openapi.yaml` rather than deleting it in this commit.
3. **No bulk endpoint.** "Download all" is N presigns issued from
   the client, each with the existing 5-minute TTL. A ZIP-bundle
   endpoint would mean the receiver streams bytes it currently
   only signs, which is a different piece of work.

## Non-goals

- No byte proxying. The receiver mints presigned URLs and RustFS
  serves the bytes; that stays.
- No change to the upload path or the S3 key convention.
- No permission change — presigning a tenant's own artifact is the
  same check the kind route already makes.

## Acceptance

- Two artifacts of the same kind download **different** bytes.
- A cross-tenant artifact id returns 404, not 403 — matching
  `assertRunInTenant`'s existing behaviour
  (`tenant_artifacts.go:180-192`).
- An unknown artifact id returns 404 with the run's not-found
  shape.
- The artifacts tab's multi-select and download-all work against
  the new route.

## Related

- BOOP-382 — the tab that consumes it.
- BOOP-221 — the presign path this extends.