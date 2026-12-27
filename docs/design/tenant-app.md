# Tenant app

> `app.booppr.com` — `apps/web-tenant`. Where a tenant's members live:
> runs, findings, reports, billing, and settings. Implements BOOP-37
> through BOOP-42. Every screen consumes the
> [styleguide](./styleguide.md); only page-specific layout and flow
> live here.
>
> **Revision 4** adopts the `AppShell` (234px sidebar + main pane) on
> the violet + mint identity, in both themes. The prior light chrome
> is gone. The shell is `TenantShell` in
> [`apps/web-tenant/src/app/_components/tenant-shell.tsx`],
> which mounts `AppShell` from
> [`packages/ui/src/app-shell/`](../../packages/ui/src/app-shell/).

## Roles

| Role     | Can                                                                             |
| -------- | ------------------------------------------------------------------------------- |
| `member` | read everything; submit feedback; trigger "Review now"                          |
| `admin`  | everything member can + settings write, members, repos, secrets, billing portal |

The settings layout hides admin-only nav items from members entirely
(no disabled-menu teasing). The gate is the server layout, which reads
the caller's live role from `/api/me/tenants`; the session claims are
not the authority.

## App shell

```
┌──────────┬─────────────────────────────────────────────┐
│ ▣ acme   │  Home · acme                    actions…    │
│          ├─────────────────────────────────────────────┤
│ ⌂ Home   │                                             │
│ ⑂ PRs    │              page content                   │
│ 〰 Runs   │                                             │
│ 〽 Reports│                                             │
│ ⌸ Billing│                                             │
│          │                                             │
│ WORKSPACE│                                             │
│  Persona │                                             │
│  Models  │                                             │
│  Skills  │                                             │
│  Budget  │                                             │
│  Runner  │                                             │
│  Setup   │                                             │
│  Secrets │                                             │
│  Repos   │                                             │
│  Members │                                             │
│  Audit   │                                             │
│          │                                             │
│ ▨ Monthly│                                             │
│   reviews│                                             │
│ ──────── │                                             │
│ ◍ alice  │                                             │
└──────────┴─────────────────────────────────────────────┘
```

- **Sidebar (234px, `AppShell`):** the workspace identity header at the
  top (tenant name, subtitle), then grouped navigation:
  - **Primary (`Overview`):** Home
  - **`Build`:** Goals & Plans, Tickets, Knowledge
  - **`Review`:** Pull requests, Runs
  - **`Insights`:** Reports, Billing
  - **`Workspace`:** Settings, Audit log
    Every nav item keeps a stable `data-testid="boop-nav-*"` anchor.
    Below 900px it collapses to a 60px icon rail with a mobile `Sheet`
    drawer trigger.
- **Topbar (59px, `Topbar`):** clickable breadcrumbs (`eyebrow` / `title`)
  on the left; a single right cluster holding page actions, `⌘K` Command
  Palette trigger, `?` Help Guide drawer trigger (`HelpDrawer`), and
  `<ThemeToggle />`.
- **Orientation & Factory surfaces:**
  - **Getting Started & Guides:** Home, Goals, Tickets, and Knowledge
    surface dismissible `GuideCallout` cards persisted in `localStorage`.
  - **Knowledge Hub (`/t/<slug>/knowledge`):** 4 URL-synced tabs —
    `Themes`, `Repo learnings` (revision-safe edit), `Learned rules`
    (approve/dismiss), and `Risk areas`.
  - **Tickets (`/t/<slug>/tickets`):** authoring via a `"New ticket"`
    slide-over `Sheet`, resolved goal/theme/repo links (no raw UUIDs),
    and linked PR/Run lineage on detail views.
  - **Goals & Plans (`/t/<slug>/goals/[id]`):** plan readiness checklist
    and `"Generate plan"` kickoff action (`POST /api/tenants/{id}/goals/{goalId}/plan`).
  - **Settings (`/t/<slug>/settings/*`):** 3-pillar hub and sub-nav —
    `AI & Review` (Persona, Stage models, Skills, Providers, Secrets with
    explicit precedence notice), `Orchestration & Execution` (Runner &
    interactive Event Routing with K8s image/CPU/memory tucked in a
    closed `Collapsible`, honest `.boop/setup.yaml` template, Repos,
    Budget), and `Workspace` (Members).
- **Active item:** `--popover` fill with a 1px `--input` ring and
  `--foreground` text. The active key is derived from the path, so the
  sidebar tracks the URL without per-page wiring.
- **Usage card:** pinned above the user row — monthly reviews as a
  percentage, a `SpendingBar`, and a detail line. Omitted when the
  layout has no usage figure to report.
- **User row:** avatar, name, subtitle with `DropdownMenu` sign-out
  (`POST /auth/logout`).
- **Page content:** one primary action per page
  ([styleguide §7.1](./styleguide.md#71-the-component-set)).

## `/login`

Single centered card, 400px: the square brand mark,
"Sign in to BoopPr", one `Continue with GitHub` button. `?return=`
round-trips through OAuth (BOOP-37). A signed-in user hitting
`/login` redirects to their last tenant's home.

`/login` sits outside `TenantShell` — no sidebar, no topbar. The
root layout is chrome-free precisely so this card can stand alone.

- **No-tenants state:** the card swaps to "You are not a member of any
  BoopPr organization yet." + `Create one` (→ `/signup`) + a note:
  "Ask your admin to invite your GitHub login."

## `/t/<slug>/home`

The 30-second answer to "is Boop working, and what happened lately."

- **Three `<KpiCard>`s:** Reviews today, Cost this month (vs budget),
  Active members. Success rate is not in the KPI response yet.
- **Recent reviews:** the last 10 runs. Desktop is a semantic
  `<Table>` (PR title + `owner/repo#N`, status, cost, duration,
  started); below 900px it is a card list. The PR title is joined from
  the PRs feed, best-effort. Row click → run detail.
- **Onboarding checklist** card pinned on top until dismissed or
  complete (see [signup §step 6](./signup.md#step-6--landing-on-tslughome)).
- **Empty state (no runs yet):** the vector pug beside "No reviews yet.
  Open a PR in an installed repo — Boop posts in one to three minutes."
  plus an `Open GitHub` button.

## `/t/<slug>/runs`

The full history, and the operator counterpart to the PR queue.
Cursor-paginated (25/page) over the same data the home table shows:

- **Toolbar (inside the card, not a second card):** repo `Input`,
  status `Select` (labels Pending / Running / Completed / Failed),
  `My PRs` and `Triggered by me` `Checkbox`es, and `Clear filters`.
- **Row:** the PR title as the heading, `owner/repo#PR` beneath it as
  the sub-heading, status, model, cost, duration, started. Desktop
  uses a semantic `Table`; below 900px each run is a card with the
  title first.
- **Empty (filter) state:** `EmptyState` — "No runs match these
  filters." — with `Clear filters`.

## `/t/<slug>/runs/<id>` — run detail

The deepest screen, and the operator drill-down. Header + seven
tabs (BOOP-38, BOOP-375).

**Header bar:** repo#PR + title (link to the PR hub and GitHub),
`<RunStatusBadge>`, model, cost in `code`, started→ended, and the
commit / review number / trigger line. The PR link is the way back to
the entity; the run is not a destination of its own. `Prompt agent`
sits with the header actions and opens the fix-prompt dialog described
under the PR hub, scoped to this review.

| Tab           | Content                                                                                                                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Summary**   | The tenant-safe structured summary (verdict, classification, narrative, findings by severity, coverage gaps, failed experts), with a `View on GitHub` link. Runs without a summary fall back to the derived findings. |
| **Timeline**  | The agent timeline: each stage as a task, and inside it the expert, model, and tool spans the run recorded. Reasoning and tool output come from the curated per-span detail.                                          |
| **Findings**  | Table of every finding: lens, severity, `path:line` (link to the inline comment on GitHub), rationale, posting state (`posted` / `rejected` / `not posted`). Rejected rows show the kill-filter reason.               |
| **Telemetry** | Per-stage table: stage, model, prompt/completion tokens, cost, cache-hit %. STE polish panel: iterations + final drift count.                                                                                         |
| **Feedback**  | Existing feedback list (rating, category, comment, finding chips, author, time) + `<FeedbackForm>`. Submit appends without reload.                                                                                    |
| **History**   | Re-run lineage: this run's parent ↑ and superseding runs ↓ as linked rows with SHAs.                                                                                                                                  |

- **Artifacts are an operator surface.** The tenant console has no
  artifact tab and no artifact download. Raw artifacts stay in the
  admin console; the tenant sees the curated timeline and summary.
- **Failed run:** the summary tab leads with the error tail in a
  sunken well (`--boop-bg` inside a bordered `--boop-surface`) +
  `Rerun` primary action.
- **In-flight run:** the timeline animates (the pug's nose pulsing); tabs that
  need finished data show skeletons. Poll every 5s; stop on terminal
  state.

## `/t/<slug>/prs` — the review queue

One card. The toolbar carries the repo `Input`, the status `Select`,
the `My PRs` and `Triggered by me` `Checkbox`es, and `Clear filters`.
The card header carries the count ("N total"). Cursor pagination; the
footer is a quiet "End of list" when there is no next page.

- **Desktop (≥900px):** a semantic `Table` — PR (title +
  `owner/repo#N` + GitHub state chip), Author, Review
  (`<PrStatusBadge>`), Last seen, Triggered by, Action.
- **Mobile (<900px):** a card per PR with the title first, then the
  status and GitHub state, the repo key, the author / last-seen line,
  and `Review now`. No horizontal scroll; the first column cannot
  collapse.
- **`Review now`** is disabled for a non-open PR with a reason;
  non-open rows still render. The action shows "Queuing…" while in
  flight and a success `Alert` with a `View run` link.
- **Empty state:** `EmptyState` — "No PRs match these filters." with
  `Clear filters`, or "No PRs tracked yet." with the install hint.

## `/t/<slug>/prs/<owner>/<repo>/<number>` — PR detail

The review hub. One fetch (BOOP-122) answers the page.

- **Header:** PR title (link to GitHub), `<PrStatusBadge>`, GitHub
  state chip, `cached facts` badge when the row is stale, the
  `owner/repo#N` key, author, diff stats, files / commits / review
  comments, merge state, head SHA, labels, reviewers. Actions:
  `Review now` (disabled for non-open PRs, matching the feed) and
  `Open on GitHub`. On mobile the actions sit below the title, never
  beside it.
- **Stats strip:** runs, completed, total cost, total tokens, review
  time. Two columns on a phone, five on desktop.
- **Latest review:** the newest run — status, review `#N`, commit,
  cost, duration, and how many findings it raised and resolved.
  `Open review` opens that run's summary tab. The verdict and the
  narrative live in the run summary.
- **Findings:** the PR-scoped ledger, `All` / `Open` / `Resolved`
  `ToggleGroup`, lens/severity tag filters, location, finding,
  lifecycle badge, and the GitHub thread. A resolved row names the
  run that closed it. Capped at the 200 newest rows; the subtitle
  says so when truncated.
- **Prompt agent:** BOOP-482, the header action beside the findings
  ledger. It opens a dialog with the generated fix prompt (BOOP-481)
  in a scrollable block, the coverage count ("N of M findings
  shown"), a `Copy prompt` action, and the CLI equivalent
  (`boop prs prompt <owner>/<repo>#N --state <state>`). The dialog
  carries its own `Open` / `Resolved` / `All` filter; switching it
  refetches, so the prompt text and the coverage count describe the
  same filter. The run detail opens the same dialog scoped to one
  review, with the receiver's default (`include=actionable`) and the
  `boop runs prompt <run-id>` hint. Nothing is posted to GitHub.
- **Reviews:** every review of the PR, newest first (started, review
  `#N`, status, trigger, cost, duration, commit); row click → run
  detail. This is the review timeline, below the findings it explains.

## `/t/<slug>/reports`

A `ToggleGroup` picks the dimension — **By model**, **By skill**, **By
user**, **By repo** — and `<TimeRangePicker>` sets the window. Each
dimension card: a bar series, a time series once the range has more
than one bucket, and `Export CSV` (ghost). Charts use the styleguide
semantic palette only — no chart-rainbow. The empty state names the
range; a one-bucket range shows the bars, not an empty line plot.

## `/t/<slug>/billing`

- **Plan card:** the plan name in title case, `Priority` (the internal
  `boop-medium` class is stripped for display), storage quota, and the
  monthly review limit.
- **Usage MTD:** the spend bar against the budget; today's review count
  beneath it. The bar turns `followup` at 80%, never red — the cap is a
  ceiling, not a failure.
- **Invoices:** `EmptyState` — "No invoices yet." — with the next step.
  Invoices appear after the first paid month.

## `/t/<slug>/audit`

Tenant-scoped audit log as a `DataTable`: when, action (`code`),
actor, target. Filters: actor (contains), action (exact), target, and
the time range. Row click opens the shadcn `Dialog` with the full event
JSON. `Export CSV` is the table's toolbar action; the footer is a quiet
"End of log".

## `/t/<slug>/settings/*`

Settings has its own sub-nav (a wrapping row under a `Settings`
heading, inside the content area): Persona, Models, Skills, Budget,
Runner, Setup, Secrets, Repos, Members, then an `Audit log →` link
out. The whole segment is admin-gated — a member sees
"Admins only — your membership in `<slug>` is a member role." and no
nav. Most pages are a form built on `FormField` with the sticky save
bar; the fields and the save and error states are the page's own.

### Persona

The persona picker (tier-filtered; each option carries its description)
plus the structured addendum: vocabulary pairs (From / To), forbidden
terms as removable chips, three tone sliders (humor, formality,
verbosity), naming conventions, and a 2kB notes editor with its live
count. Save PATCHes `config/persona`; the confirmation says the next
runner Job picks it up.

### Models

Table per pipeline stage (walkthrough, classify, each expert slot,
narrate, ste-polisher): model dropdown (OpenRouter catalog),
temperature slider (0–1, 0.05 steps), max-tokens input. `Test
connection` per row (spinner → check icon / error line). `Use defaults` ghost
resets the whole table (confirm modal).

### Skills

The 30-skill catalog as toggle cards: skill name, one-line
description, tier floor, enable switch. Rows come from `/api/skills`
— the same source the runner's ConfigMap renders from — and toggling
PATCHes `default_skill_set`. Custom lenses (BOOP-341) are
`{name, prompt}` entries plus an optional per-lens `model` and
`temperature`, added into `custom_skills` behind a name + prompt +
model + temperature form, with inline editing of the per-lens
overrides on each saved row. Blank model/temperature means "inherit".
The form warns when the authored lenses meet the plan's dispatch
ceiling, because lenses past it do not run.

Note the naming: the screen and the API say **skills**. Earlier
revisions of this spec said "lenses"; the rename is done in code and
the old vocabulary is gone.

### Budget

Monthly USD cap input, alert thresholds (% chips at 50/80/100),
on-cap behavior radio (`pause` / `continue` / `continue + bill
overage` — each with a one-line plain-language consequence). Current
usage bar read-only on top.

### Runner

Image source select (`stable` / `latest` / pinned tag with digest
display), CPU/memory request+limit inputs, active deadline, per-stage
timeouts. A warning line when values exceed the tier's envelope.

### Setup (`.boop/setup.yaml`)

Code editor (mono, line numbers) + `Validate` (parses and lints
against the JSON schema; errors list inline with line links) +
`Test on a sample PR` (kicks a setup-only Job, links to the run).

### Secrets

OpenRouter key as `<SecretInput>` (fingerprint + rotation stamp once
set). GitHub App credentials read-only (App ID, installation ID, key
fingerprint). Every write lands in the tenant audit log.

### Repos

Table: repo, status badge (`provisioning` / `ready` / `stale`), last
synced SHA, size, LFS toggle, actions (`Re-sync`, `Remove` — remove is
a type-the-name confirm). `Add repo` button opens the repo picker
(repos the GitHub App can see). Adding kicks PVC provisioning; the
row shows `provisioning` until `ready`.

### Members

Table: avatar, login, role select, added, last seen, actions.
`Invite by GitHub login` input on top. Removing the last admin is
blocked client- and server-side with the reason stated: "Every
organization keeps at least one admin."

## Cross-cutting states

| State                    | Pattern                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------- |
| Loading (page)           | skeleton of the page's own shape — never a bare spinner                             |
| Loading (action)         | button spinner + label stays; no double-submit                                      |
| Error (page)             | `EmptyState` with what broke + `Retry`; 5xx includes the request ID                 |
| Error (save)             | inline field errors; the save bar stays dirty                                       |
| Rate limited (daily cap) | toast: "Daily review cap reached (5 for Solo). Resets 00:00 UTC." + link to billing |
| Offline                  | top banner: "Connection lost. Reading cached data."                                 |

## Key flows

**Trigger a review from the app.** PRs → `Review now` → toast → the
runs list gains a `pending` row → row flips `running` → `succeeded`.
Total clicks: 1.

**React to a bad finding.** Run detail → Findings → find the row →
Feedback tab → rating + "wrong" + comment → submit → row shows the
feedback chip. The feedback lands in `review_feedback` for the
narrator's future passes.

**Tune the voice.** Settings → Persona → edit sample lines → watch
the preview → save. Next run uses it. No deploy, no ticket.
