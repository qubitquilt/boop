# BOOP-285: web-tenant — reports + prs + billing

## Status

Landed with the phase-12 tenant UI wave (`641ba67`, PR #268). Exit-criterion verification: not recorded.


## Goal

The remaining read-heavy tenant screens: reporting breakdown,
the PRs feed with the on-demand "Review now" button, and the
billing view.

## Sub-tickets

- 285a: `/t/[slug]/reports`. Four charts: by-model, by-lens,
  by-user, by-repo. Each backed by
  `GET /api/tenants/<id>/reports/<dimension>`. A
  `<TimeRangePicker>` at the top drives the date range. CSV
  export per chart.
- 285b: `/t/[slug]/prs`. PRs feed with status badges,
  filters (repo, author, status), and a "Review now" button
  per row. Clicking POSTs to
  `/api/tenants/<id>/prs/<owner>/<repo>/<number>/review`
  (BOOP-274c).
- 285c: `/t/[slug]/billing`. Current plan card, usage-MTD
  progress bar, invoices list. Tenant admin sees a "Manage
  payment" link to the Stripe portal (BOOP-260 stub for
  now).

## Files

- `apps/web-tenant/src/app/t/[slug]/reports/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/reports/[dimension]/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/prs/page.tsx`
- `apps/web-tenant/src/app/t/[slug]/billing/page.tsx`

## Exit criterion

A tenant member views the by-model report for the last 30
days; the chart renders with seeded data. They trigger an
on-demand review on a PR; the receiver creates a Job. The
billing page shows the current plan + usage.

## Depends on

- BOOP-274, BOOP-280, BOOP-278

## Stack slot

37.