# BOOP-382: web-tenant — run detail tabs

## Status

Landed with the PR entity wave (PR #380; `67d6ec2`). Exit-criterion verification: not recorded. e2e/30-tenant.spec.ts coverage landed with the wave (19 tests green against the mock receiver).


## Goal

Reshape the four data tabs so each one answers its question
without leaving the product.

## Background

`runs/[id]/page.tsx:63-79` fires **all five** fetches on every
tab switch, with `cache: "no-store"` and no `revalidatePath`
anywhere in the app. Tab state is URL-driven via `?tab=` and
`RunTabsNav` does a full `router.push`. Each tab gets data it
does not render.

**Summary** is a card titled *"The review lives on GitHub"* plus
the narrate artifact in a `<pre>`. The narrate markdown is the
review output, but unstructured and unlabelled.

**Findings** renders lens and severity as two of five columns, so
the same two values repeat down every row and neither is usable
as a filter.

**Telemetry** sets `maxWidth: 900` around eight `KpiCard`s, which
is where the run-totals layout problem shows.

**Artifacts** shows `uploaded` state (an uploaded artifact is the
only kind shown — the state is assumed), a sha256 prefix, and the
full `s3_key` including the tenant/repo/job directory prefix.

## Scope

1. **Summary tab.** Render the BOOP-375 structured artifact —
   verdict, lenses run/failed/skipped, findings by severity, files
   touched, coverage gaps, failed experts. Fall back to derived
   data from the existing findings + telemetry responses when the
   artifact is absent, which is the case for every run predating
   BOOP-375. Drop the *"The review lives on GitHub"* card as the
   primary content; keep a plain link out.
2. **Findings tab.** Severity and lens become tags and filters,
   not columns (BOOP-379). Location and headline remain columns.
3. **Telemetry tab.** Fix the run-totals layout and drop the
   `maxWidth: 900` cap.
4. **Artifacts tab.** Drop the `uploaded` state column (assume
   it), drop the sha256 column, and render only the artifact's
   **filename** rather than the full `s3_key` directory prefix.
   Kind becomes a tag, not a column. Add checkbox multi-select,
   *Download selected*, and *Download all* against BOOP-378's
   id-keyed route.
5. **Optional, recommended:** collapse the per-tab fetches behind
   one aggregated endpoint, the same shape as BOOP-373, so a tab
   switch stops re-fetching four resources it does not read.

## Non-goals

- No change to the **feedback** or **history** tabs. Both work
  and neither was raised.
- No change to the GitHub thread as the canonical copy of the
  review.

## Acceptance

- `pnpm --filter @boop/web-tenant lint`, `typecheck`, `test` green.
- The summary tab renders real content for a run with no summary
  artifact, and does not error.
- Severity and lens filter the findings table; neither is a
  column.
- Download selected and download all retrieve the right bytes
  when two artifacts share a kind — the bug BOOP-378 exists to
  fix.
- `e2e/30-tenant.spec.ts` covers the reshaped tabs.

## Related

- BOOP-375 — the summary artifact rendered here.
- BOOP-378 — the id-keyed download route.
- BOOP-379 — tags, filters, full width.
- BOOP-373 — the endpoint shape to copy for step 5.