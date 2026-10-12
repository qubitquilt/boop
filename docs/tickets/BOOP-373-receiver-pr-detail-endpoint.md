# BOOP-373: receiver — PR detail endpoint

## Status

Landed with the PR entity wave (PR #380; `44bb56c`). Exit-criterion verification: not recorded.


## Goal

One endpoint that answers the whole PR view, so the page is one
fetch instead of four.

## Background

The run detail page currently fires five fetches on **every tab
switch**, with `cache: "no-store"` and no `revalidatePath`
(`web-tenant/src/app/t/[slug]/runs/[id]/page.tsx:63-79`). A PR
view built the same way adds more of the same.

`github.FetchPullRequest` (`internal/github/client.go:82-114`)
returns six fields — `Number`, `HeadSHA`, `BaseRef`, `Title`,
`State`, `Merged` — so the header cannot be built from it alone.
Meanwhile `tracked_prs.state` and `last_review_run_id` are
already fetched by `GET /api/tenants/{id}/prs` and rendered
nowhere.

## Scope

1. **Widen `github.PullRequest`** and `FetchPullRequest` with:
   author login + association, body, draft, mergeable +
   mergeable_state, additions, deletions, changed_files, commits,
   review_comments, labels, requested_reviewers. Populate the
   BOOP-370 columns from it. Keep it to **one** REST call — a
   header that costs five round trips is a header we do not
   render.
2. **`GET /api/tenants/{id}/prs/{owner}/{repo}/{number}`** behind
   `RequireSession` + `RequireTenantRole(member)`, returning
   `{ pr, runs[], findings_rollup, telemetry_rollup,
   open_findings[] }`.
3. **Runs** joined on `(tenant_id, owner, repo, pr_number)` via
   the BOOP-372 `idx_runs_pr`, newest first.
4. **Telemetry rollup** aggregated across the PR's runs: summed
   tokens and cost, run count, success count, wall-clock span.
5. **Findings rollup** from `pr_findings` grouped by state and by
   severity; `open_findings[]` carries the full rows for the
   filterable table.
6. **Live fetch is best-effort.** GitHub slow or down → serve the
   cached `prs` row with `github_fresh: false` rather than failing
   the page. A PR page that 502s because GitHub had a bad minute
   is worse than one showing four-minute-old facts.
7. `apps/api/openapi.yaml`, then `make -C apps/receiver api-gen`
   and `api-drift`.

## Non-goals

- No pagination inside the aggregate. A PR's run count is bounded
  in practice; if that stops being true, cursor the `runs` array
  as its own key rather than widening this endpoint.
- No change to `GET /api/tenants/{id}/prs` (the list).

## Acceptance

- `make -C apps/receiver api-drift` clean.
- A tenant member receives the full payload for a PR in their
  tenant.
- A non-member gets 403; a PR belonging to another tenant gets
  **404, not 403** — matching `assertRunInTenant`'s existing
  cross-tenant behaviour (`tenant_artifacts.go:180-192`).
- With GitHub unreachable, the endpoint still returns the cached
  PR with `github_fresh: false` and a 200.

## Related

- BOOP-370 — the `prs` columns this populates and reads.
- BOOP-371 — `pr_findings` drives the rollup.
- BOOP-380 — the view that consumes it.
- BOOP-382 — the run detail tabs get the same treatment.