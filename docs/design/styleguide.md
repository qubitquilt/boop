# Styleguide

> The brand and the design tokens. Every screen in the three
> surfaces consumes from this page and nothing else. When a
> screen needs a value that is not here, add it here first.
>
> **Revision 3** drops the old light/cream split. The October 2026
> redesign settled on a single dark + lavender (`#8977df`) direction;
> this is the default for every BoopPr surface (booppr.com,
> app.booppr.com, admin.booppr.com). The marketing site carries the
> photographic pug mascots on this canvas; the apps carry the square
> brand mark.

## 0. Design direction

One source: [`packages/ui/src/tokens.css`](../../packages/ui/src/tokens.css).
The apps and the marketing site both load it and nothing else.
Anything new must fit the dark + lavender + dense system below.

| Surface                       | Theme           | Notes                                  |
| ----------------------------- | --------------- | -------------------------------------- |
| `booppr.com` (marketing)      | Dark + lavender | Same canvas as the apps. Mascots stay. |
| `app.booppr.com` (tenant)     | Dark + lavender |                                        |
| `admin.booppr.com` (platform) | Dark + lavender |                                        |

The apps are dense on purpose: developers live here, density beats
decoration. The marketing site breathes, but on the same dark canvas.
The voice (booppr.com/styleguide.md §2) and the brand mark
(booppr.com/styleguide.md §1) stay the same as before — only the
visual language changed.

## 1. Brand

|                |                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------- |
| Product name   | **BoopPr** (the GitHub App, the website, the wordmark)                                    |
| Internal name  | `boop` (repo, packages, images)                                                           |
| Tagline        | A loyal little pug who reviews your pull requests.                                        |
| Mark           | The Boop pug — a flat line-art face (see §1.1). 🐾 paw prints only as a fallback favicon. |
| One-line pitch | Boop reads your PR and leaves the findings on the table.                                  |

### 1.1 The mascot (Boop, the pug)

Qodo's lesson is that a drawn character carries "lightness" better
than any adjective. BoopPr has the best mascot on the market — own
it, with rules.

- **Style:** flat vector sticker illustration — cream-fawn coat,
  chocolate-brown floppy ears and muzzle mask, thick navy outlines,
  big glossy eyes, chibi proportions. `assets/boop-default.jpeg` is
  the character reference for every variation.
- **Asset registry** — canonical file per state (alternates live in
  [`assets/`](./assets/)):

| State                         | Canonical file          | Alternates      | Ships in                                     |
| ----------------------------- | ----------------------- | --------------- | -------------------------------------------- |
| `hero` — PR bubble + wordmark | `boop-default.jpeg`     | —               | landing hero photo card                      |
| `wag` — success               | `boop-happy-1.jpeg`     | `happy-2`       | save success, first-run toast                |
| `sniff` — in progress         | `boop-search-1.jpeg`    | `search-2/3`    | loading, in-flight run, provisioning         |
| `ears-down` — failure         | `boop-sad-1.jpeg`       | `sad-2`         | failed run, page error, 404                  |
| `ears-down` — apologetic      | `boop-sad-3.jpeg`       | —               | admin 403, role-gated pages                  |
| `peek` — empty states         | `boop-popup-3.jpeg`     | `popup-1/2/4`   | empty runs/PRs/invoices, CTA peek            |
| `paw-shake` — welcome         | `boop-handshake-1.jpeg` | `handshake-2/3` | onboarding done, invite sent, tenant created |
| `sleep` — paused              | `boop-sleep-1.jpeg`     | —               | paused tenant, daily-cap notice              |
| `point` — CTA                 | `boop-point-2.jpeg`     | `point-3`       | "add a repo" nudges                          |
| `magnify` — reviewing         | `boop-focus-1.jpeg`     | `focus-2/3`     | run detail in-flight, docs                   |

Do not use `boop-point-1.jpeg` — its background is baked dark,
off-set from the rest. Generation prompts and the consistency
workflow live in [mascot-prompts.md](./mascot-prompts.md). New
states join this table explicitly — no ad-hoc art.

What ships today: `boop-default.jpeg` and `boop-popup-3.jpeg` are
the only two copied into `apps/web-site/public/assets/`. The rest
are registered for future states. Both apps use `boop-mark.png`
instead (below).

- **Backgrounds:** the set ships as JPEG with a baked white
  background. Blend modes do not fix a baked white plate on a dark
  canvas — `multiply` swallows the pug, `screen` keeps the plate — so
  the marketing site frames each mascot in `.mascot-wrap`, a warm
  cream (`#faf7f2`) matte that reads as a deliberate photo card
  (`apps/web-site/src/app/globals.css`). The apps do not use these
  JPEGs at all; they use the transparent square mark below.
- **Usage caps:** hero gets one mascot. Each app view gets at
  most one, in empty/error/loading states. Mascot never appears inside
  tables, findings, forms, or next to pricing.
- **Sizes:** 40px (nav lockup, inside the amber disc), 72px
  (empty states), 300px (hero).
- **Wordmark:** the hero art carries the "Boop" wordmark; every other
  state omits it. In app chrome, pair the mark with `BoopPr` in
  display weight.
- **Square brand mark (`boop-mark.png`)** — a transparent 906×906 PNG
  on the fawn disc (`--boop-brand-mark`). It is the mark in the
  `AppShell` workspace switcher on both apps, in the tenant login
  card, and in the marketing nav lockup. The same file ships from
  `apps/web-admin/public/boop-mark.png`,
  `apps/web-tenant/public/boop-mark.png`, and
  `apps/web-site/public/boop-mark.png`.

This governs alongside the voice rule "dog, lightly": the drawing is
the lightness; the copy stays plain.

Personality, in order of importance:

1. **Honest.** Boop says "probably breaks," never "definitely breaks."
   The site makes the same kind of promises — specific and kept.
2. **Plain.** Short words. Short sentences. No adjective does work a
   noun or a number could do.
3. **Warm, in small doses.** A paw print on the loading state. A bone
   on the done state. One flourish per screen, maximum.
4. **Technical.** Boop's readers are developers. Show them the diff,
   the table, the tokens. Decoration is noise.

## 2. Voice on the web surface

The [voice contract](../product.md#voice-contract-what-boop-will-never-say)
applies to all public copy. Site-specific rules:

- **Banned words** (site-wide, incl. landing): seamless, robust,
  cutting-edge, enterprise-grade, world-class, next-generation,
  revolutionary, powerful, effortless, leverage, utilize, facilitate,
  empower, supercharge, unlock.
- Sentences cap at 20 words on the landing page. Headlines cap at 10.
- American spelling. "Sign in," not "log in" — match the buttons.
- Contractions are fine in UI chrome and marketing copy. Boop's own
  posted comments stay contraction-free (product contract).
- Pug metaphors: one per section, and only where a reader already
  smiles. Pricing tables stay metaphor-free.
- Numbers beat adjectives. "8 inline comments, max" beats
  "comprehensive coverage."

### Copy patterns

| Situation           | Pattern                      | Example                                                         |
| ------------------- | ---------------------------- | --------------------------------------------------------------- |
| Button              | verb, 1–2 words              | Get Boop · Install the app · Save                               |
| Empty state         | what is missing + what to do | "No runs yet. Open a PR in an installed repo."                  |
| Error               | what broke + who acts        | "We could not reach GitHub. Try again in a minute."             |
| Confirm destructive | name the consequence         | "Pausing stops all reviews for acme. Members keep read access." |
| Success             | past tense, one line         | "Persona saved. The next run uses it."                          |

## 3. Color

One theme: **Dark + lavender.** Tokens are the source of truth — see
[`packages/ui/src/tokens.css`](../../packages/ui/src/tokens.css).
Every surface consumes them; the marketing site no longer ships its
own `:root` block (it imports the package tokens).

### Dark surface (every surface)

| Token                   | Value     | Use                                              |
| ----------------------- | --------- | ------------------------------------------------ |
| `--boop-bg`             | `#111113` | page background — near-black                     |
| `--boop-surface`        | `#161618` | cards, tables, modals                            |
| `--boop-surface-2`      | `#1b1b1e` | raised cards, usage card, banners                |
| `--boop-surface-3`      | `#1e1e21` | inputs, hover, search trigger                    |
| `--boop-surface-hover`  | `#19191c` | table-row and list-row hover                     |
| `--boop-border`         | `#29292d` | default 1px border                               |
| `--boop-border-strong`  | `#303035` | inset border on active nav, icon buttons         |
| `--boop-border-soft`    | `#252529` | row separators inside surfaces                   |
| `--boop-fg`             | `#f4f4f5` | primary text                                     |
| `--boop-fg-strong`      | `#efeff1` | h1/h2                                            |
| `--boop-fg-soft`        | `#d7d7db` | secondary text                                   |
| `--boop-fg-muted`       | `#93939b` | tertiary, breadcrumbs, nav labels                |
| `--boop-fg-faint`       | `#6f6f76` | timestamps, placeholders                         |
| `--boop-fg-disabled`    | `#55555c` | disabled controls                                |
| `--boop-accent`         | `#8977df` | primary accent — lavender                        |
| `--boop-accent-strong`  | `#7869c2` | gradient stop for primary buttons                |
| `--boop-accent-softer`  | `#6759ae` | gradient stop for primary buttons                |
| `--boop-accent-ink`     | `#faf9ff` | text on accent                                   |
| `--boop-accent-soft`    | `#211f2a` | selected row wash                                |
| `--boop-accent-wash`    | `#2d2c33` | banner/header gradient border                    |
| `--boop-accent-on-soft` | `#a59beb` | accent text on accent-soft                       |
| `--boop-brand-mark`     | `#f2c27d` | fawn disc behind the transparent `boop-mark.png` |
| `--boop-blocking`       | `#c76f58` | 🔴 blocking finding / failed run                 |
| `--boop-followup`       | `#d0ae5c` | 🟡 follow-up / warning                           |
| `--boop-optional`       | `#6cc393` | 🟢 optional / succeeded                          |
| `--boop-info`           | `#6c98e0` | running, neutral notice                          |

Status mapping (runs): `pending` → `--boop-fg-muted`, `running` →
`--boop-info`, `succeeded` → `--boop-optional`, `failed` →
`--boop-blocking`, `canceled` → `--boop-fg-soft`.

Tier mapping (findings): Blocking → `--boop-blocking`, Follow-up →
`--boop-followup`, Optional → `--boop-optional`. The tier dot is
always rendered — color is never the only signal (accessibility).

Rules:

- `--boop-accent` is the only brand color in UI. It marks the one
  primary action per screen.
- Never tint whole sections red or green. State lives in badges and
  dots, not in backgrounds.
- Contrast floor: WCAG AA (4.5:1 body, 3:1 large text). The pairs
  above already pass.

### Legacy aliases

The pre-redesign light theme named its tokens `--boop-color-*`.
Pages that have not been ported yet — the tenant settings
sub-pages, the signup funnel, and the admin charts lib — still read
those names, so `tokens.css` keeps a block of aliases mapping each
one to the closest dark-surface token. Without them those inline
styles resolve to unset custom properties and the text and borders
disappear. Grep for `var(--boop-color-` across `apps/` before
deleting the block; when the last read is gone, the block goes with
it.

## 4. Typography

Two families, loaded as variable fonts with system fallbacks.

| Role         | Font               | Fallback                                                            |
| ------------ | ------------------ | ------------------------------------------------------------------- |
| UI + display | **Inter**          | `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif` |
| Code + data  | **JetBrains Mono** | `ui-monospace, "SF Mono", Menlo, monospace`                         |

**All three surfaces load both families through `next/font/google`.**
Each root layout declares `Inter` and `JetBrains_Mono` with a CSS
variable and maps it onto the two token names:

| Variable           | Defined by        | Value                                  |
| ------------------ | ----------------- | -------------------------------------- |
| `--boop-font-ui`   | every root layout | Inter + the system stack               |
| `--boop-font-mono` | every root layout | JetBrains Mono + the system mono stack |

`tokens.css` also declares both with the system stacks as the value,
so anything reading the tokens without a layout (tests, Storybook, a
consumer of `@boop/ui` alone) still renders real text. A root
layout always wins over the `:root` default because its value is an
inline style on `<html>`.

`next/font` downloads at build time and self-hosts the files — there
is no runtime request to Google, and the Docker build stages need
network access (they already have it for `pnpm install`). The
marketing site keeps `--font-ui` / `--font-mono` as aliases for its
own `globals.css`.

**Never write `var(--boop-font-ui, <fallback>)` in app code.** The
variable always resolves; a second fallback in the `var()` only
hides the mistake where a component asks for a family that was never
loaded.

Scale — dense, but nothing under 11px and 14px body:

| Token          | Size                | Use                                                           |
| -------------- | ------------------- | ------------------------------------------------------------- |
| `2xs`          | 11px                | micro labels, table column headers — labels only, never prose |
| `xs`           | 12px                | timestamps, captions                                          |
| `sm`           | 13px                | secondary text, table cells                                   |
| (no token)     | 14px                | default body — `--boop-font-size`                             |
| `md`           | 15px                | emphasized body, nav labels                                   |
| `lg`           | 16px                |                                                               |
| `xl`           | 19px                | h3                                                            |
| `2xl`          | 22px                | page titles                                                   |
| `3xl`          | 28px                | kpi values                                                    |
| (landing only) | 24 / 32 / 34 / 46px | h2, h1 mobile, h1 desktop                                     |

The first redesign shipped 8/9/10/11px on the theory that dense apps
want tiny type. It did not survive contact: 8px labels were hard to
read and 11px body made every screen feel cramped. 11px is the floor
now and it is labels-only — uppercase, letterspaced, context-carried.
If a read needs prose, step up to `xs` or `sm`.

The unported tenant settings pages still set `fontSize: "0.875rem"`
(14px) and friends inline rather than reading a token. Same values —
match them to the token scale when those pages get ported.

Rules:

- One `h1` per page. Landing gets one display `h1`.
- Numeric columns in tables use `code` (mono aligns digits).
- Bold is 600. Nothing uses 700+.
- Line length on the landing page: 60ch max for prose blocks.

## 5. Space, radius, elevation

- **Grid:** 4px base. Spacing tokens: `4, 8, 12, 16, 24, 32, 48, 64`.
- **Page gutter:** `--boop-gutter`, 24px desktop / 20px tablet /
  14px phone. Max content width: 1120px (landing), 1280px (apps).
- **Alignment differs by surface, deliberately.** The marketing site
  centers its column (`.wrap { margin: 0 auto }`). The consoles do
  not: the content pane has no `maxWidth` and starts at the gutter,
  so a dense table reads from a fixed left edge rather than drifting
  toward the middle of a wide window. See
  [README.md design principle 5](./README.md#design-principles).
  Page containers read the token — never a hardcoded padding.
- **Radius:** `4` inputs, `6` buttons + badges, `8` cards + modals,
  `10` large surfaces, `999` pills + toggles.
- **Elevation:** one level only on the dark surface —
  `0 1px 2px rgba(0,0,0,0.24), 0 4px 16px rgba(0,0,0,0.32)` on cards
  and popovers. No stacked shadows. Larger surfaces get
  `0 12px 35px rgba(0,0,0,0.32)`.
- **Density:** apps default to compact tables (36–50px rows). The
  landing page breathes; the apps work.

### 5.1 Breakpoints

Three tiers. They live in the **responsive layer at the bottom of
`packages/ui/src/tokens.css`** as custom-property overrides plus a
handful of structural rules.

The whole UI is inline styles, so a component cannot react to a
breakpoint on its own. **The contract is: read the tokens. If a
component needs to react to a width, add a token there first.**

| Tier    | Width     | Sidebar                       | Gutter | Topbar |
| ------- | --------- | ----------------------------- | ------ | ------ |
| Desktop | >900px    | 234px, labels                 | 24px   | 59px   |
| Tablet  | 641–900px | 60px icon rail, labels hidden | 20px   | 59px   |
| Phone   | ≤640px    | 60px icon rail                | 14px   | 54px   |

Rules that hold at every width:

- **Never a fixed-width sidebar that isn't the token.** The `AppShell`
  reads `--boop-sidebar-width` for `width`, `minWidth`, and
  `maxWidth` together — `minWidth` alone is what pins the column
  open, and all three must collapse together.
- **Sidebar labels hide via `data-boop-rail-hide`.** Anything textual
  in the rail carries it; anything that must stay gets
  `data-boop-rail` on its flex parent so it can center.
- **Tables scroll inside their card, never the page.** Mark the
  scroll container `data-boop-scroll-x`. A page-level horizontal
  scroll takes the sidebar and topbar with it. When a table is built
  from div grids rather than `<table>`, the header row and the body
  rows go in **one** scroll container — they share a fixed grid, so
  scrolling them separately drifts the columns apart.
- **Grid tracks floor at their share of the container.** Use
  `minmax(min(100%, 220px), 1fr)`, never `minmax(220px, 1fr)` and
  never `repeat(4, 1fr)`. The `min(100%, …)` is what lets a track
  collapse instead of forcing an overflow.
- **Page headers wrap.** A title block beside an action needs
  `flexWrap: "wrap"` and a `flex: "1 1 240px"` on the text, or the
  action squeezes the lead copy into a two-word column.
- **Touch targets** grow to 40px under `pointer: coarse` only. Mark
  them `data-boop-touch`. A mouse keeps the dense 28px target.
- **Long strings break.** Repo paths and SHAs get `data-boop-break`
  (`overflow-wrap: anywhere`) instead of setting a min-content floor.
- `prefers-reduced-motion` is honored globally, including
  `scroll-behavior: auto`.

## 6. Iconography and emoji

- UI icons: 14–18px stroke style, `1.7` stroke width, `linecap/linejoin: round`
  (inline SVG components in the apps; the marketing site keeps a
  minimal set in its `globals.css`).
- Emoji is brand chrome, not an icon system. Licensed uses:

| Emoji    | Where                                                                  |
| -------- | ---------------------------------------------------------------------- |
| 🐾       | wordmark, loading states, empty-state mascot, status-thread references |
| 🦴       | success celebrations (run succeeded, setup done)                       |
| 👀       | "watching / in progress" where it echoes the GitHub reaction mode      |
| 🔴 🟡 🟢 | finding tiers — always with the tier word next to it                   |
| ❌       | failure states                                                         |

- Emoji never appears inside: finding bodies, table cells of data,
  form labels, error messages, buttons. This mirrors the product's own
  contract (no emoji in inline comment bodies).

## 7. Components

### 7.1 Base set (now living in `@boop/ui`)

The full set ships from `packages/ui/src/`. Apps import from
`@boop/ui`. The list:

The primitives split into two groups by origin. The **original set**
predates the redesign and kept its public APIs when the visuals
changed; the **new set** arrived with it. Every name here is exported
from `packages/ui/src/index.ts`.

| Component                                                       | Group    | Notes                                                                                                                                                                   |
| --------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AppShell`                                                      | new      | 234px sidebar + main pane. The workspace switcher, primary nav, optional sections, usage card, and user row all live in this primitive. Both apps mount it at the root. |
| `Topbar`                                                        | new      | 59px-tall breadcrumbs + right-side actions.                                                                                                                             |
| `Surface`, `SurfaceHeaderTitle`                                 | new      | the standard card. `tone="danger"` tints the title.                                                                                                                     |
| `Button`                                                        | new      | `primary` (gradient lavender) / `secondary` / `danger` / `ghost`, `sm` and `md`.                                                                                        |
| `IconButton`                                                    | new      | 25×25 / 28×28 quiet button.                                                                                                                                             |
| `Toggle`                                                        | new      | 29×17 pill switch.                                                                                                                                                      |
| `Tabs`                                                          | new      | underline-style tabs with 1px accent indicator.                                                                                                                         |
| `FilterPills`                                                   | new      | the "All runs / Needs attention" pattern.                                                                                                                               |
| `EmptyState`                                                    | new      | title + description + action + optional image.                                                                                                                          |
| `Toast`                                                         | new      | bottom-right 310×62 dark surface.                                                                                                                                       |
| `StatusDot`                                                     | new      | the standalone status glyph behind the badges.                                                                                                                          |
| `KpiCard`                                                       | original | gradient card with optional icon, big mono value, trend chip.                                                                                                           |
| `RunStatusBadge`                                                | original | dot+label, status-colored border.                                                                                                                                       |
| `PrStatusBadge`                                                 | original | same as `RunStatusBadge`; spec-keyed.                                                                                                                                   |
| `DataTable`                                                     | original | bordered surface, dark header, Export-CSV button.                                                                                                                       |
| `CostTable`                                                     | original | the cost-shaped table.                                                                                                                                                  |
| `ConfigForm`                                                    | original | zod-driven form, dark + gradient primary.                                                                                                                               |
| `SecretInput`                                                   | original | write-only password field.                                                                                                                                              |
| `TimeRangePicker`                                               | original | preset chips with dark + accent-soft active state.                                                                                                                      |
| `RoleGate`                                                      | original | invisible server gate.                                                                                                                                                  |
| `FeedbackForm`                                                  | original | rating dots in `--boop-accent`, generic payload shape.                                                                                                                  |
| `charts`                                                        | original | `TimeSeriesChart` / `BarSeriesChart` / `DonutChart` with the new palette.                                                                                               |
| `SpendingBar`                                                   | new      | the spend/usage bar. Also the bar inside the `AppShell` usage card.                                                                                                     |
| `BarChart` / `DonutLarge`                                       | new      | the larger presentational charts.                                                                                                                                       |
| `Avatar`, `LangDot`                                             | new      | identity primitives.                                                                                                                                                    |
| `FindingRow`, `ReviewRow`, `MemberRow`, `RepoCard`, `HealthRow` | new      | the list primitives.                                                                                                                                                    |
| `Input`                                                         | new      | the dark text input.                                                                                                                                                    |
| `csv`                                                           | original | `toCsvMatrix` + `downloadCsvFile` utilities.                                                                                                                            |

`BarChart` / `DonutLarge` are a presentational pair, not a second
generation of the `charts` trio. The `charts` exports take
already-bucketed series for the reports and metrics pages; the
presentational pair carries gradient fills and a center-label donut
for styled summary surfaces. Pick by job.

## 8. Accessibility

- WCAG AA contrast, verified per token pair in §3.
- Every status and tier has a word or a shape next to the color.
- Focus rings: 2px `--boop-accent` outline, 2px offset, never removed.
- All interactive targets ≥ 28×28 (apps) / 44×44 (marketing).
- `prefers-reduced-motion`: kill the pulse on running badges; no
  parallax anywhere, ever.
- Keyboard: full tab order on tables (row actions via menu), modals
  trap focus, `Esc` closes.

## 9. What we never ship

- Gradient hero backgrounds, glassmorphism, floating cards at angles.
- Stock photography or 3D mascot renders of a pug.
- Carousels. Anywhere.
- Interstitials between signup and the product.
- Cookie banners before consent tooling exists (no trackers on the
  landing page at launch; add the banner when analytics lands).
- A "AI-powered" badge. The product speaks for itself.
