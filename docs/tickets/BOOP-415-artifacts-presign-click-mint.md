# BOOP-415: artifacts — mint presigned download URLs at click time

**Found by:** the 2026-10-12 dogfood of the auto-fix wave (PR #396's
re-review `eb76a307`). The author opened a summary-artifact link the
UI had minted minutes earlier; S3 answered AccessDenied because the
signature had already expired.

## Goal

A presigned artifact URL must still work when the user gets to it.
Every download path mints the presign at click time, and no dead
link is ever rendered.

## Background

The receiver presigns GETs with a 5-minute TTL
(`RustFSGetTTLSeconds`, default 300 — `artifacts.go:445`; the PUT
side defaults to 15 minutes). The URL carries the expiry
(`X-Amz-Expires=300`, `X-Amz-Date`); after that S3 answers
AccessDenied.

**Verified not a missing-object case.** The object existed
(`summary/summary.json` under the run's prefix, `xl.meta` in place,
uploaded 21:15); the link the user held was minted 21:20:25 and died
21:25:25.

**Surface audit (2026-10-12):**

| Surface | Behavior today | Verdict |
|---|---|---|
| web-tenant artifacts tab | presign minted per click (`presignArtifactDownloadByID` → `window.open`) | correct mechanic |
| web-tenant artifacts tab, "Download all" | N presigns minted in a loop, each `window.open` after the previous `await` | broken: the popups after the first are blocked (no user gesture), so the flow appears to "download nothing" |
| web-tenant summary tab | fetches the artifact server-side at render (`serverGet` → fetch → parse) | no presign in the DOM at all |
| web-admin run-log viewer | presign minted at viewer open, then fetched in-browser | dead only when the viewer sits open > 5 min before a retry |
| CLI | no artifact download surface | n/a |

The failure the dogfood hit is therefore **not** a stale-href bug in
a page — it is the shape of the flow: any URL minted away from the
moment of interaction is dead by the time a human uses it, and the
only such flow left is the one this ticket fixes. The audit exists
so a future surface does not reintroduce the shape.

## Design

1. **`downloadOne` → blob download.** Presign at click (unchanged),
   then `fetch` the URL in-page and hand the bytes to the browser as
   a Blob object URL with the artifact's filename. The presigned URL
   never reaches the address bar (where it outlives its validity and
   reads like a reusable link), and the download cannot silently
   expire between mint and click. A failed fetch renders the error
   state the row already has.
2. **`downloadMany` → sequential awaited blob downloads.** Same
   helper per artifact, awaited in order. Browser multiple-download
   consent fires once and the flow works; no popup-blocker race.
3. **TTL stays 300s.** A presigned URL is a bearer credential; the
   fix is minting at the moment of use, not widening the window a
   leaked link works in.
4. **The run-log viewer's retry path** re-mints on each retry —
   leave the initial fetch (it happens within seconds of the mint)
   and add the re-mint to the retry button only if a dogfood shows
   the viewer open past 5 minutes before a retry. Not in this
   ticket; the audit row above records the boundary.

## Non-goals

- No receiver change (no TTL change, no streaming endpoint — the
  BOOP-378 non-goal stands: the receiver signs bytes, it does not
  stream them).
- No server-side proxy streaming surface.
- No change to the summary tab (already server-side).

## Acceptance

- `pnpm --filter @boop/web-tenant lint + typecheck + test` green with
  a test pinning the blob-download helper (fetch called with the
  presigned URL, the anchor's href/download read at click time, the
  object URL revoked).
- `downloadMany` over two requests with a deferred first presign
  mints the second presign only after the first download resolves,
  and issues N fetches in order — the sequencing test covers the
  flow "Download all" exists to fix.
- No `window.open` of a presigned URL remains in `apps/web-tenant`.
  The web-admin run-log viewer's fetch-failure fallback still opens
  the presigned log URL in a tab (the audit row above records the
  boundary: it dies only when the viewer sits open past the TTL
  before a retry). Converting that fallback to the blob mechanic is a
  follow-up, not this ticket.

## Effort

~120 lines including tests; one component file.

## Related

- BOOP-378 — the artifact download endpoint this flow rides
- BOOP-372 — the missing-object class this ticket's diagnosis ruled out
- BOOP-388 — the run-log presign surface the audit covered
