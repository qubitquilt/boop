# BOOP-379: ui — tag primitive, filterable table, full-width containers

## Status

Landed with the PR entity wave (PR #380; `643bd7a`). Exit-criterion verification: not recorded. The Storybook-story item did not land — no Storybook exists in the workspace; the deviation is recorded in the wave commit.


## Goal

Give the shared primitives what the findings and artifacts views
need, and stop the list pages capping themselves at 1280px.

## Background

**Severity and lens are columns today.** `findings-tab.tsx:47-48`
renders `lens` and `severity` as two of five columns, so every
finding repeats the same two values down the page and neither can
be used as a filter. The request is for them to be tags the reader
filters by.

**Two competing table systems.** Four list pages hand-roll CSS
grids — runs, home's recent runs, the PRs feed, audit — and each
duplicates its `gridTemplateColumns` string verbatim on both the
header row and the row template, so adding a column means editing
the same string twice in the same file. The other surfaces use
`DataTable`, a real `<table>` at `width: 100%`.

**The pages cap themselves.** runs / prs / home / audit set
`maxWidth: 1280`; run detail 1200; the telemetry and artifacts
tabs 900. The surrounding pane already scrolls
(`t/[slug]/layout.tsx:71-85`), so nothing downstream needs the
cap.

## Scope

1. **`Tag` primitive** in `packages/ui`, plus a filter bar that
   drives `DataTable` by tag value rather than as a column.
   Storybook story covering the empty, single, and multi-select
   states.
2. **`DataTable` gains tag-filter support** — a column may
   declare itself as a filter dimension rather than a rendered
   cell. CSV export keeps emitting the underlying value.
3. **Remove the `maxWidth` caps** on the four list pages and on
   the run / PR detail tab containers. Preserve the existing
   `data-boop-scroll-x` responsive rules (`tokens.css:226-242`),
   which are scoped to real `<table>` children on purpose — the
   CSS-grid pseudo-tables scroll through the wrapper only, so
   check both at the 900px breakpoint.
4. **Extract the duplicated grid template** so a table declares
   its columns once. Optional, but it is the reason the grid
   tables are harder to change than the `DataTable` ones.

## Non-goals

- No visual redesign. This is a layout and affordance change.
- No change to `CostTable`. It is unused by the tenant surface and
  the reports page uses the chart primitives.

## Acceptance

- Workspace `pnpm typecheck` and `pnpm lint` clean; affected app
  builds pass.
- A severity tag filters the findings table and the row count
  updates.
- List tables expand past 1280px on a wide viewport.
- The <900px responsive behaviour is unchanged — assert it, since
  the CSS-grid and `<table>` paths scroll differently.

## Related

- BOOP-380 — the PR detail view.
- BOOP-381 — home and runs.
- BOOP-382 — the run detail tabs.