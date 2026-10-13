# BOOP-281: web-tenant — run detail

## Status

Landed with the phase-12 tenant UI wave (`641ba67`, PR #268). Exit-criterion verification: not recorded.


## Goal

The deepest screen in the tenant UI. Tabs for summary,
findings, telemetry, artifacts, feedback, and history. Drives
the per-tenant analysis + artifact retrieval the user
specified.

## Sub-tickets

- 281a: header bar — PR title, branch, author, status badge
  (`<RunStatusBadge>`), model, cost, started/ended. Pulls
  from `GET /api/tenants/[id]/runs/[runID]`.
- 281b: Findings tab. Table per finding with lens, severity,
  path:line, rationale, posted/rejected status. Links to
  the inline view on GitHub.
- 281c: Telemetry tab. Token counts per stage, model, cost
  split (prompt vs completion), cache hit ratio. Renders
  from
  `GET /api/tenants/[id]/runs/[runID]/telemetry`.
- 281d: Artifacts tab. List of artifact metadata
  (kind, size, sha256). Each row links to the download
  endpoint from BOOP-274d, which mints a presigned GET URL
  with a 5-minute TTL on click.
- 281e: Feedback tab. Existing feedback list + a
  `<FeedbackForm>` for new submissions. Posts to BOOP-274b.
- 281f: History tab. Re-run lineage. Parent run links up;
  superseded-by links down.

## Files

- `apps/web-tenant/src/app/t/[slug]/runs/[id]/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/runs/[id]/summary-tab.tsx`
- `apps/web-tenant/src/app/t/[slug]/runs/[id]/findings-tab.tsx`
- `apps/web-tenant/src/app/t/[slug]/runs/[id]/telemetry-tab.tsx`
- `apps/web-tenant/src/app/t/[slug]/runs/[id]/artifacts-tab.tsx`
- `apps/web-tenant/src/app/t/[slug]/runs/[id]/feedback-tab.tsx`
- `apps/web-tenant/src/app/t/[slug]/runs/[id]/history-tab.tsx`

## Exit criterion

A tenant member opens a seeded run; every tab renders; the
feedback form posts and the row appears in the list.
Clicking an artifact opens a presigned URL that downloads
the artifact bytes.

## Depends on

- BOOP-280, BOOP-278

## Stack slot

33.