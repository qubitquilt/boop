# Tenant console UX review — the PR is the entity

> Reviewed 2026-10-28 against `apps/web-tenant` and `packages/ui`.
> Evidence: 16 tenant routes captured at 1440×900 and 390×844, dark
> theme, plus the PR list and PR detail in light. Measured from the
> rendered DOM (computed styles, contrast pairs, palette shares), not
> from memory. Captures live in `/tmp/opencode/design-analysis/out`
> for the session; the durable findings are below.
>
> **The entity model was re-issued on 2026-11-16.** The October model is
> kept as history under [Entity model (October 2026)](#entity-model-october-2026-the-pr-is-the-entity-kept-as-history);
> the current model is [Entity model, re-issued](#entity-model-re-issued-2026-11-16-the-review-is-the-consoles-unit).
> The rest of this review is the October record.

## Verdict

**Needs work.** The data model is already PR-centric; the console is
not. A PR owns its reviews, its findings ledger, and its lifecycle,
but the UI treats a **run** as the destination and a PR as a row that
links to one. On a phone the PR title collapses out of the table
entirely. The control layer is a mix of native inputs, hand-rolled
grids, and shadcn primitives — three idioms where one belongs.

The fix is not a repaint. It is a re-centering: **PR list → PR hub →
review timeline**, with the run detail kept as the operator drill-down.
Everything else in this document serves that.

## What was measured

| Signal                 | Finding                                                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Type scale (PR list)   | 11 / 12 / 13 / 14 / 15px. The page's largest text is 15px; the topbar carries the h1.                                                                                                                                                                        |
| Type scale (PR detail) | Adds 28px KPI values. The entity title is 22px, the same step as a page title.                                                                                                                                                                               |
| Dark palette           | `#0b0914` page (90.4% of the PR list pixels), `#1e1836` sidebar/popover (7.5%), violet accent 0.1–7.5% by surface.                                                                                                                                           |
| Light palette          | 97.3% near-white on the PR list, 5.7% ink. A one-row feed reads as an empty page.                                                                                                                                                                            |
| Contrast               | `--text-faint` passes in both themes (light `#6B6288` 5.29:1, dark `#8F89A8` 5.94:1). `--text-disabled` is 3.44:1 / 3.52:1 — disabled only, so exempt, but the disabled "End of list" is the most prominent action on the page.                              |
| Status glyphs          | The badge glyphs (`✓ ● — ✕ ○`) render as **tofu boxes** in Atkinson Hyperlegible Next. The text still carries the state; the promised shape is missing.                                                                                                      |
| Mobile grid            | The PR list's first track is `1.6fr`; the fixed tracks (100+110+110+120px) exceed the 330px content column, so the `fr` track computes to 0. **The PR title is invisible**; the status badge overlaps its space. The runs list (`1.7fr`) fails the same way. |

## The five issues that matter

### 1. The PR is not the hub (high)

The richest surface is `/runs/<id>` (seven tabs). The PR page is a
header, five KPI cards, and two `DataTable`s. To learn what the latest
review decided, a tenant must open a run, find the Summary tab, and
read "Derived from this run's findings" — a fallback message, not an
answer. The PR page also has no **Review now** action; the list is the
only place to trigger one.

The review history is presented twice, neither at the PR level:

- a Runs table on the PR page, and
- a History/Lineage tab inside a run.

**Target:** the PR detail is the review workspace. Latest review first,
findings ledger second, review timeline third; the five operator cards
compress into one stats strip.

### 2. Mobile hides the entity (blocker)

At 390px the PR list and runs list lose their first column. The header
says "PR" and the cell is empty; the row starts at the author. The
screenshots show the overlap plainly. On the PR detail, five KPI cards
stack into five full screens before the first finding appears.

This is the styleguide's own rule failing in the hand-rolled grids:
grid tracks must floor at their share — `minmax(min(100%, 220px), 1fr)`,
never a bare `fr` beside fixed tracks. The fix is not a wider scroll
container; it is a mobile list of cards where the title is the first
line.

### 3. Three table idioms, one product (high)

Four surfaces hand-roll a CSS grid (`prs`, `runs`, `home`, `audit`);
three use `DataTable` (`PR detail` runs/findings, Members); the rest
use ad-hoc lists. The grids:

- have no table semantics (`role="table"` or `<table>`),
- sort nothing,
- scroll horizontally as a unit, but collapse their flexible track,
- duplicate the same header/row/inset code four times.

`DataTable` already owns sorting, tag filters, CSV, empty rows, and
keyboard row activation. The feed lists need cursor pagination, which
`DataTable` should not own — so use the shadcn `Table` primitives for
the feeds and reserve `DataTable` for bounded datasets. One semantic
table primitive, two behaviors.

### 4. The control layer is ad hoc (high)

Every filter bar mixes native and shadcn:

| Surface                      | Today                                       | Should be                          |
| ---------------------------- | ------------------------------------------- | ---------------------------------- |
| PR / runs status filter      | native `<select>` with inline `selectStyle` | `Select`                           |
| "my PRs" / "triggered by me" | native checkbox + `accentColor`             | `Checkbox` + `Label` (or `Switch`) |
| Notice / error               | tinted `<div>`                              | `Alert`                            |
| Empty states                 | four different divs/paragraphs              | `EmptyState`                       |
| Report dimensions            | custom pills                                | `ToggleGroup`                      |
| Time presets                 | custom pills                                | `ToggleGroup`                      |
| Finding state                | plain text "open"/"resolved"                | `Badge`                            |
| Cached facts / labels        | dashed span / bordered span                 | `Badge variant="outline"`          |
| Status icons                 | Unicode glyphs (tofu)                       | lucide icons                       |

The app's own `Input`, `Button`, `Badge`, `Tabs`, `Separator` and
`Skeleton` already exist. The missing pieces are `Alert` (a standard
shadcn component) and the barrel exports for `Select`, `Checkbox`,
`Switch`, `ToggleGroup`, `Table`, `Label`, `Separator`, `Skeleton`.

### 5. Language drifts between product and engineering (medium)

Tenant-visible copy includes "pre-BOOP-124 run", "boop-medium" as a
priority class, "Stripe integration is stubbed", "action (exact, e.g.
repo.add)", and "Run detail". A tenant cares about **reviews**, **PRs**,
**findings**, and **cost**. Internal ticket ids and runner concepts
belong in the run detail's operator tabs, not in the first sentence a
tenant reads.

"Reviewed" and "open" sit side by side on the PR header with no labels:
one is Boop's review axis, the other is GitHub's PR state. Label the
axes or separate them visually.

## Surface findings

### `/prs` — PR feed

- Filters are a separate card with a title and subtitle. The list is a
  second card. The filters should be the list's toolbar; one card.
- The count `1 total` is the only signal of result size; when the list
  is empty the table row says "No tracked PRs match the filters." —
  acceptable copy, wrong component.
- "Review now" is offered on every row regardless of GitHub state
  (`merged`/`closed`). The spec says open rows. Disable it for
  non-open PRs with a reason, or hide it.
- The disabled "End of list" primary button floats in the void. It is
  the loudest thing on a one-row page. Replace with a quiet footer
  ("End of list" text) or a `Button variant="ghost"` that is only
  present when there is a next page.
- The mobile card view is missing (see issue 2).

### `/prs/[owner]/[repo]/[number]` — PR detail

- Five `KpiCard`s (runs, completed, cost, tokens, review time) are the
  first content. They answer an operator's question, not the tenant's
  ("what did Boop find, and what do I do?").
- No **Review now** action. The list is the only trigger.
- The latest review has no summary. The verdict is in the run's
  Summary tab (and is often "—" for pre-artifact runs). **Recommend a
  `latest_summary` field on the PR-detail API** (verdict, confidence,
  classification, narrative, review number) so the hub can answer the
  question without opening a run. Until then, show the latest run's
  status, review number, commit, cost, and a "Open review" link, and
  label it honestly.
- Findings: the lifecycle is a text column ("open"/"resolved") while
  the run page uses badges ("Posted"/"Rejected"). Use one badge
  vocabulary. The lens/severity tag filters are good; keep them.
- The runs table sorts by Started ascending by default (the screenshot
  shows `STARTED ▲`), while the subtitle says "newest first". The
  `DataTable`'s default sort is the first column ascending; set
  `defaultSortKey="started_at" defaultSortDir="desc"` or reverse the
  rows.
- Label chips and the "cached facts" pill are spans. Use `Badge`.
- Labels, reviewers, and the head SHA are a dense run-on line. Group
  them: identity row, facts row, labels row.

### `/runs` — runs feed

- The same first-column collapse on mobile.
- It is nearly identical to the PR feed, with a model column. That is
  fine as the **operator** view, but the two pages need distinct jobs:
  PRs = work to do, Runs = what the system did (cost, model, tokens).
- The status filter offers pending/running/succeeded/failed, while the
  badge says "Completed" for succeeded. Keep the wire enum, but the
  filter labels should match the badges ("Completed", not "succeeded").

### `/runs/[id]` — run detail

- Seven tabs, not the six in `docs/design/tenant-app.md`. Update the
  spec.
- The Summary tab's fallback copy "Derived from this run's findings —
  no summary artifact (a pre-BOOP-124 run)" is internal. Replace with
  "This review predates structured summaries. These findings are the
  record."
- The header's PR link is good; keep it. The run is a drill-down, not
  a destination.

### `/home` — dashboard

- Three KPI cards, not the spec's four (success rate is missing).
- The recent-runs grid has the same collapse on mobile (the PR column
  is a bare `1.5fr`; the title is absent because the home grid shows
  only `owner/repo#N`).
- The page answers "is Boop working" with cost and counts but not "what
  needs me". Add a "PRs needing attention" block when the data
  supports it (open findings / failed reviews); until then, keep the
  recent reviews but lead with the PR title.

### `/reports`

- The dimension pills are custom. Use `ToggleGroup`.
- "1 buckets in range" — pluralize.
- A one-bucket chart draws one bar at the bottom of a 490px plot. The
  chart should scale to the data or say "One bucket in this range".
- Native date inputs are acceptable for now; label them.

### `/billing`

- "Plan: team" and "boop-medium" mix product and internal vocabulary.
  Say "Medium" (or the plan's display name) and "Priority".
- The invoices empty state is a paragraph. Use `EmptyState`.
- "Reviews today 7" sits on its own line, right-aligned, with no bar
  or context. Pair it with the daily cap.

### `/audit`

- Hand-rolled grid. Use `Table`.
- The time presets are custom pills. Use `ToggleGroup`.
- "action (exact, e.g. repo.add)" is developer copy. Label it "Action"
  with helper text "Exact match, e.g. repo.add".
- The row dialog is good; keep it.

### `/settings/*`

- The settings sub-nav duplicates the sidebar. It is a second nav for
  the same destinations (and "Audit log →" duplicates the sidebar
  "Audit"). Either make it a real sub-nav with a clear scope (settings
  only, no Audit) or drop it and rely on the sidebar.
- Persona: the choice cards are custom radios; the tone sliders are
  native ranges; the vocabulary "from/to" fields have no visible
  labels; the tag "×" is a bare span. Use `ToggleGroup`/`RadioGroup`
  for the choice, `Label` + `Input` for the pair, and a real button
  for remove. The `Slider` primitive is not vendored; either add it
  (and its Radix dependency) or style the native range with the token
  accent.
- Members/Repos/Skills already use the shared `DataTable`; keep them
  as the reference for the rest.

## Target design

### Entity model (October 2026: the PR is the entity, kept as history)

```
Workspace
└── PR (owner/repo#N)        <- the entity the tenant works with
    ├── GitHub state         open | merged | closed      (read-only)
    ├── Review state         none | in_flight | reviewed | failed | skipped
    ├── Findings ledger      open | resolved | not-verifiable, across reviews
    └── Review (run)         1..N, ordered by review_number
        ├── status           pending | running | succeeded | failed | canceled
        ├── trigger          push | comment | on-demand | sync
        ├── commit           head SHA reviewed
        ├── summary          verdict, classification, narrative, confidence
        └── findings         per-run posted/rejected record
```

### Entity model, re-issued (2026-11-16: the review is the console's unit)

The factory changes what a console entry is, so the model above is
superseded. The fields below are the shipped ones: every run row in both
consoles carries its anchor (`anchor_type` of `pr`, `ticket`, `branch`,
or `repo`, and `anchor_ref`), its repository, commit, review number,
profile, and timing.

```
Review (the tenant console's unit)
├── identity        run id (the Job name), review_number
├── code target     what the review is about: anchor_type + anchor_ref
│   ├── pr          owner/repo#N      (anchor_ref is the PR number)
│   ├── ticket      the ticket reference
│   ├── branch      the branch reference
│   └── repo        the repository reference
├── code            owner/repo, commit_sha, base_ref, stack_vector
├── profile         review | review-autofix | triage | planning |
│                   coding | coding-foreman | learning
├── state           pending | queued | running | parked | succeeded |
│                   failed | canceled
├── timing          enqueued_at, started_at, ended_at, duration_ms
├── summary         verdict, classification, narrative, confidence
└── findings        per review: posted | rejected | not posted

Code target (the platform's unit of work)
├── subject         anchor_type + anchor_ref
├── repository      owner/repo
└── reviews         every run anchored to it, newest first
```

- **The tenant's unit is a review.** The tenant reads a review's state,
  summary, findings, telemetry, and feedback, and the run detail is that
  review's page. The nav and the URL still say `Runs`; the badges and
  tables say review (`Review #N`, `Latest review`, `Reviews`).
- **The platform's unit of work is the code target.** A workflow runs for
  a subject, and a review is one pass over it. The subject is the anchor:
  a pull request, a ticket, a branch, or a repository.
- **The link between them is the anchor on the review.** A review carries
  its target's identity (anchor, repository, PR number, commit), and a
  target collects its reviews: the pull request hub lists them newest
  first (by start time, with `review_number` as the row's identity), and
  the run detail links back to the hub. A review without a PR anchor is
  titled by its repository and has no PR link.
- **The vocabulary is seven wire states, not five.** `pending`,
  `queued`, `running`, `parked`, `succeeded`, `failed`, `canceled`. The
  tenant reads three live words over the first four (Starting, Waiting,
  Running); the operator keeps all seven. The old model's five-value run
  status is history, and the review-state badge now has six values
  (`none`, `queued`, `in_flight`, `reviewed`, `skipped`, `failed`).
- **The findings ledger keeps its three states.** The pull request
  findings ledger is the cross-review one (`open`, `resolved`,
  `not-verifiable`); a single review's findings table records what
  happened to each finding (`posted`, `rejected`, `not posted`).

### PR list (work queue)

```
┌ Review queue ────────────────────────────────────────────────┐
│ [repo ▾] [status ▾] [my PRs ○] [triggered ○]       12 PRs    │
├──────────────────────────────────────────────────────────────┤
│ Add the PR entity wave            ● Reviewed   latest #27    │
│ qubitquilt/boop#357 · @michael   open          Oct 11       │  [Review now]
├──────────────────────────────────────────────────────────────┤
```

- PR title is the heading, `repo#N` the subtitle, author in the row.
- Review state is the badge; GitHub state is a chip (`open`, `merged`,
  `closed`) only when it is not `open`.
- Latest review = `#N` + status + relative time (needs a small API
  addition for `review_number`; until then, last-seen + state).
- Mobile: a stacked card per PR: title, repo#N + author, badge row,
  and the action. No horizontal scroll.

### PR detail (hub)

```
Add the PR entity wave   [● Reviewed] [open] [cached facts]
qubitquilt/boop#357 · @michaelruelas · +120 −40 · 6 files · 3 commits
                                              [Review now] [GitHub ↗]

┌ Latest review ──────────────────────────────────────────────┐
│ Review #27 · Completed · 27a1e98 · Sep 1, 12:00 PM · $0.42  │
│ 1 open · 1 resolved · 2 findings                            │
│ Verdict / summary … (when the API carries it)   [Open review]│
└─────────────────────────────────────────────────────────────┘

Findings  [All 2] [Open 1] [Resolved 1]
[Lens: clarity-patterns 1 economy 1] [Severity: high 1 info 1]
┌─────────────┬──────────────────────────────────┬──────────┐
│ Location    │ Finding                          │ State    │
│ src/…:9     │ Blocking: the loop skips …       │ ● Open   │
│ src/…:3     │ Wasteful duplicate call          │ ✓ Resolved│
└─────────────┴──────────────────────────────────┴──────────┘

Review timeline
● Review #27  Completed  push   27a1e98  5m 0s  $0.42  Sep 1
○ Review #26  Failed     comment …        —     $0.01  Aug 30
```

- Stats (runs, completed, cost, tokens, review time) move into a
  compact `dl` strip, 2 columns on mobile, not five cards.
- `Review now` is here as well as on the list.
- The findings ledger keeps the `DataTable` tag filters and adds
  state tabs; the default is **All**, so an existing filter test still
  sees every finding.
- The timeline replaces the runs table as the primary review history;
  the run rows remain linkable. Keep a `Table` underneath if a
  sortable cost/token view is still wanted (the e2e suite clicks the
  first table row).

### Run detail (operator)

The Artifacts tab is gone: raw artifacts are an operator surface, and
the tenant console has neither the tab nor the download path. The
Stages tab becomes the Timeline, an agent trace of the stages, expert
runs, model calls, and tool calls. Keep the remaining tabs; make the
Summary tab's language tenant-facing, and add a "Back to PR"
affordance beside the header (the PR link already exists).

### Shell

- Put **PRs** before **Runs** in the primary nav (the work queue is the
  destination; runs are history). Keep the URL.
- The settings section icons are all the default dot today. Use the
  lucide set (already a dependency) or drop the icons from the
  secondary section and keep the rail's accessible labels.
- Do not add a second nav for settings; the sidebar already owns it.

## shadcn convention audit

| File                                  | Violation                                                                                   | Fix                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `prs/page.tsx`                        | native `<select>`, native checkboxes, hand-rolled grid, tinted notice div, custom empty div | `Select`, `Checkbox` + `Label`, `Table` + mobile cards, `Alert`, `EmptyState` |
| `runs/page.tsx`                       | same as PRs                                                                                 | same                                                                          |
| `home/page.tsx`                       | hand-rolled grid, custom empty div                                                          | `Table` + mobile cards, `EmptyState`                                          |
| `audit/page.tsx`                      | hand-rolled grid, custom time pills, native date inputs                                     | `Table`, `ToggleGroup`, `Input` + `Label`                                     |
| `reports/page.tsx`                    | custom dimension pills                                                                      | `ToggleGroup`                                                                 |
| `pr-detail`                           | state text, dashed span, bordered label spans                                               | `Badge` (`open`/`resolved`), `Badge variant="outline"`                        |
| `pr-status-badge`, `run-status-badge` | Unicode glyphs (tofu)                                                                       | lucide `Check`/`X`/`Minus`/`Circle`/`Loader`                                  |
| `findings-tab`                        | state glyphs                                                                                | lucide                                                                        |
| `config-form`                         | native controls (check before changing)                                                     | the vendored `Select`/`Switch`/`Checkbox` where the control is a choice       |
| `billing`                             | empty invoices as a paragraph                                                               | `EmptyState`                                                                  |
| `settings/persona`                    | custom radios, native ranges, unlabeled pair                                                | `ToggleGroup`, `Label` + `Input`, real remove button                          |

## Accessibility notes (WCAG 2.1 A/AA)

- **Contrast:** body and muted text pass. Disabled text is exempt but
  should not be the only visible action. The tier/status badges pass
  their measured pairs.
- **Color is not the only signal:** status text is present, but the
  glyph is tofu — restore a real shape (lucide icon) so the styleguide's
  "word or shape" promise holds.
- **Touch targets:** sidebar rows are 33px; the styleguide grows them
  to 40px under `pointer: coarse` only if marked `data-boop-touch`.
  Nav items are not marked. Mark them, or accept the dense mouse target
  and document it.
- **Keyboard:** the `DataTable` rows are keyboard-activatable; the
  hand-rolled PR and audit rows are not (only links/buttons inside).
  Converting to `Table`/`DataTable` fixes this by construction.
- **Labels:** the filter inputs have `aria-label`; the settings
  vocabulary pair and the time-range inputs rely on placeholders.
  Add persistent labels.
- **Mobile reflow:** 1.4.10 fails today — the primary column is
  clipped and requires horizontal scrolling. Card layouts fix it.
- **Announcements:** the "Review queued" notice has `role="status"`;
  keep that when moving to `Alert`.

## Priority

1. **Mobile-first PR and runs lists** — cards below 900px; the PR title
   is always the first line. (Blocker.)
2. **PR detail as the hub** — latest review, findings ledger, review
   timeline, Review now; compact stats. (High.)
3. **One table + one control idiom** — shadcn `Table` for feeds,
   `DataTable` for bounded, `Select`/`Checkbox`/`ToggleGroup`/`Alert`/
   `EmptyState` for the chrome. (High.)
4. **Badge glyphs** — lucide icons in the status and finding badges.
   (Medium; visible, shared by admin.)
5. **Language pass** — remove internal jargon from tenant copy; label
   the two PR state axes. (Medium.)
6. **The rest of the console** — audit/reports/billing/settings
   conventions; chart empty data; settings nav. (Low–medium.)

## Follow-ups that need a backend or product decision

- Add `latest_summary` (verdict/confidence/classification) to the PR
  detail response so the hub can show the verdict without opening a
  review. This is an OpenAPI + receiver change; it cannot be generated
  in this environment (no Go toolchain), so the UI ships without it and
  labels the latest-review card by its run.
- Add `review_number` and `findings_open` to the PR feed so the list
  can show "latest #27 · 1 open" rather than last-seen only.
- Rename the nav "Runs" → "Reviews" for the tenant mental model. This
  is a product decision; the URL stays `/runs`. Not done here.

## Landed in this change

- **PR feed:** one card, shadcn `Select` / `Checkbox` / `Table`, an
  `Alert` for the trigger result, an `EmptyState`, a `Skeleton` while
  loading, and a card list below 900px. The PR title is the first line
  at every width. `Review now` is disabled for non-open PRs. The
  trigger flow is shared with the hub (`useReviewTrigger`), so the
  429/409 copy lives once; a duplicate 409 keeps its run id for a
  `View run` link.
- **PR detail:** header actions (`Review now`, `Open on GitHub`), the
  compact stats strip, the latest-review card, the reviews table
  (newest first), and the findings ledger with an
  All/Open/Resolved `ToggleGroup` plus lifecycle badges. `Review now`
  here uses the same open-PR gate as the feed.
- **Runs / home / audit / reports / billing:** the same table + mobile
  card idiom; `Alert`, `EmptyState`, and `Skeleton` in place of the
  ad-hoc divs; the audit row dialog is the shadcn `Dialog`; the report
  dimensions and the audit table are shadcn controls.
- **Settings / persona:** the persona picker keeps its native radio
  semantics (the e2e reads `input[name=persona]`), with the card
  treatment and accent moved to tokens; the vocabulary pair has visible
  From/To labels, the chips use `Badge` with a real remove button, the
  sliders use the brand accent, and the save/error states use `Button`
  and `Alert` instead of raw elements and a hardcoded `#c00`.
- **Status badges:** lucide icons replace the Unicode glyphs, so the
  shape the styleguide promises is real. Applies to both consoles.
- **Shell:** PRs precedes Runs; the Workspace items have distinct
  lucide icons instead of one fallback dot; nav rows opt into the
  40px coarse-pointer target.
- **Docs:** `docs/design/tenant-app.md` now describes the PR hub and
  the actual seven run-detail tabs; the styleguide registry list gains
  `alert`.

### Review round 2 (2026-10-28)

The BoopPr review on PR #767 asked for the trigger and the labels to be
single-sourced. Landed:

- **F1:** the hub's `Review now` now uses the feed's open-PR gate.
- **F2:** one `useReviewTrigger` hook owns the call, the 429/409
  mapping, and the notice; the feed and the hub both use it.
- **O1:** the 409 body's `run_id` is kept on `BoopApiError`, so the
  duplicate notice offers `View run`.
- **O2:** `PR_STATUS_LABELS` / `RUN_STATUS_LABELS` are exported from the
  badges and drive the filters; `PR_STATE_LABELS` is shared by the feed
  and the hub.
- **O3:** the home page reuses `fmtUSD`, `prTitleMap`, and
  `budgetAlertThreshold`.
- **O4:** the unused `ArrowUpRightIcon` / `LoaderIcon` exports are gone.
- **O5:** every GitHub href goes through `githubPullURL`; owner/repo are
  encoded once.
- **O6:** `bucketLabel` is unit-tested for the singular and plural
  branches.
- **O7:** `reasonLabel` points at the receiver's canonical vocabulary.
- **F3:** no change. CodeceptJS's `I.see` reads `body.innerText()` and
  `I.seeElement` checks `isVisible()`, so the hidden responsive twin
  cannot satisfy either. The migration the finding proposed would only
  churn the tests.
- **F4 / mr-2:** declined here; the shared feed is BOOP-444, so the
  extraction does not land as a third copy inside this PR. The ticket
  names the hook, the primitive, and the validation.
- **TRAP-1:** false positive. Route params are decoded before the GitHub
  URL is built, and `githubPullURL` encodes them once — the same as the
  API call on the page.
- **TRAP-2:** the best-effort PR fetch is deliberate (the Non-Issues
  section records the degraded join). The promise is now typed and the
  comment says why it is not in the shared error path.

### Re-review #2 (2026-10-28)

The second BoopPr review found one behavior gap and three consistency
notes.

- **F1 (paused 409):** the on-demand handler returns 409 for both a
  duplicate SHA and a paused tenant. Only the first has the JSON
  `{status: "duplicate", run_id}` body; the paused reply is plain text.
  The shared hook now branches on that body: duplicates keep the
  `View run` link, and a paused workspace gets "This workspace is
  paused. Reviews cannot be queued until an admin resumes it." instead
  of the duplicate message.
- **O1:** `prTitleMap` moved to `lib/pr-titles.ts`, beside the other
  single-purpose helpers, instead of enlarging the API-handle module.
- **O2:** `useReviewTrigger` derives its own `owner/repo#N` pending key
  from the arguments; callers no longer invent one, so a typo cannot
  light the wrong row's spinner.
- **O3:** `PRState` aliases the generated `TenantPR["state"]` union, the
  way `RunStatus` and `TrackedPRReviewStatus` do.
- **Adjacent:** the PR feed's docblock now says "review status" for
  Boop's axis and reserves "state" for GitHub. The receiver's
  `TenantOnDemandReview` comment still says paused → 404 while the
  handler sends 409; the UI handles the 409, and the comment fix is a
  receiver doc-only follow-up, not this web-tenant diff.
- **TRAP-1:** false. The home page's `import type` block already carries
  `TenantSummary`, `TenantKpi`, `TenantRunsResponse`, `PRsResponse`, and
  `TenantConfig`; the workspace typecheck passes.
- **api-2:** folded into O3.

### Re-review #4 (2026-10-28)

The fourth BoopPr review accepted the prior rounds and narrowed this
one to the table-row semantics and two test gaps.

- **F1 / TRAP-1 (table row role):** the runs table no longer puts
  `role="link"` on a `<tr>`. The row stays a row; the title is a real
  `Link` in the PR cell, matching the home table. The mobile card below
  900px is a `div`, so its `role="link"` is valid and stays.
- **O1 (param/body):** `BoopApiError` now takes the parsed body once and
  derives `param` from it in the constructor; the duplicate parse of
  the same raw body is gone (in both the client and the admin fetcher).
- **F2 (409 test):** `tenant_pages_test.js` now mocks a JSON
  `{status: "duplicate", run_id}` 409 and asserts the duplicate notice
  plus the `View run` link.
- **F3 (runs filter test):** the same file now opens the runs status
  filter and asserts all five badge labels, including the previously
  untested `Canceled`.
- **O2 (PRDetailTables sections):** declined as a follow-up. The four
  sections share one `detail` payload and one screen; splitting them is
  a prop-drilling refactor, not a correctness fix, and is better done
  when the hub grows another section.
- **O3 (persona cast):** the `personaName` line is unchanged context
  from before this PR; the persona config is a free-form record in the
  generated type. Left for a later config-typing pass.

Still open, and deliberately not decided inside this diff: the
`latest_summary` API field, the PR-feed `review_number` / open-finding
counts, the Runs → Reviews naming, and the shared feed extraction
(BOOP-444). The first three are product or data changes; the last is a
refactor with its own ticket.
