# Styleguide

> The brand and the design tokens. Every screen in the three
> surfaces consumes from this page and nothing else. When a
> screen needs a value that is not here, add it here first.
>
> **Revision 3** drops the Paper / Ink split. The prototype
> (Figma Make) settled on a single dark + lavender (`#8977df`)
> direction; this is the new default for every BoopPr surface
> (booppr.com, app.booppr.com, admin.booppr.com). The marketing
> site carries the photographic pug mascots on this canvas;
> the apps carry the square brand mark.

## 0. Design direction

One source — the [Figma Make prototype](../../apps/web-site/src/app/globals.css
parallels it; the package tokens are the canonical source of truth).
Anything new must fit the dark + lavender + dense system below.

| Surface | Theme | Notes |
|---|---|---|
| `booppr.com` (marketing) | Dark + lavender | Same canvas as the apps. Mascots stay. |
| `app.booppr.com` (tenant) | Dark + lavender | |
| `admin.booppr.com` (platform) | Dark + lavender | |

The apps are dense on purpose: developers live here, density beats
decoration. The marketing site breathes, but on the same dark canvas.
The voice (booppr.com/styleguide.md §2) and the brand mark
(booppr.com/styleguide.md §1) stay the same as before — only the
visual language changed.

## 1. Brand

| | |
|---|---|
| Product name | **BoopPr** (the GitHub App, the website, the wordmark) |
| Internal name | `boop` (repo, packages, images) |
| Tagline | A loyal little pug who reviews your pull requests. |
| Mark | The Boop pug — a flat line-art face (see §1.1). 🐾 paw prints only as a fallback favicon. |
| One-line pitch | Boop reads your PR and leaves the findings on the table. |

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

| State | Canonical file | Alternates | Ships in |
|---|---|---|---|
| `hero` — PR bubble + wordmark | `boop-default.jpeg` | — | landing hero, nav lockup, logins |
| `wag` — success | `boop-happy-1.jpeg` | `happy-2` | CTA band, save success, first-run toast |
| `sniff` — in progress | `boop-search-1.jpeg` | `search-2/3` | loading, in-flight run, provisioning |
| `ears-down` — failure | `boop-sad-1.jpeg` | `sad-2` | failed run, page error, 404 |
| `ears-down` — apologetic | `boop-sad-3.jpeg` | — | admin 403, role-gated pages |
| `peek` — empty states | `boop-popup-3.jpeg` | `popup-1/2/4` | empty runs/PRs/invoices, CTA peek |
| `paw-shake` — welcome | `boop-handshake-1.jpeg` | `handshake-2/3` | onboarding done, invite sent, tenant created |
| `sleep` — paused | `boop-sleep-1.jpeg` | — | paused tenant, daily-cap notice |
| `point` — CTA | `boop-point-2.jpeg` | `point-3` | final CTA, "add a repo" nudges |
| `magnify` — reviewing | `boop-focus-1.jpeg` | `focus-2/3` | run detail in-flight, docs |

  Do not use `boop-point-1.jpeg` — its background is baked dark,
  off-set from the rest. Generation prompts and the consistency
  workflow live in [mascot-prompts.md](./mascot-prompts.md). New
  states join this table explicitly — no ad-hoc art.
- **Backgrounds:** the set ships as JPEG with a baked white
  background. On the dark surface the app wraps them in a
  amber-tinted card (the same disc the prototype uses for the
  brand mark) or uses `mix-blend-mode: screen`; the marketing
  site uses the dark card.
- **Usage caps:** hero gets one mascot. Each app view gets at
  most one, in empty/error/loading states. Mascot never appears inside
  tables, findings, forms, or next to pricing.
- **Sizes:** 34px (nav lockup), 72px (empty states), 300px (hero).
- **Wordmark:** the hero art carries the "Boop" wordmark; every other
  state omits it. In app chrome, pair the mark with `BoopPr` in
  display weight.
- **Square brand mark (`boop-mark.png`)** — a 1024×1024 PNG that
  lives in the sidebar workspace switcher and the auth screens.
  It's the prototype's mark; the same file ships from
  `apps/web-admin/public/boop-mark.png` and
  `apps/web-tenant/public/boop-mark.png`.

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

| Situation | Pattern | Example |
|---|---|---|
| Button | verb, 1–2 words | Get Boop · Install the app · Save |
| Empty state | what is missing + what to do | "No runs yet. Open a PR in an installed repo." |
| Error | what broke + who acts | "We could not reach GitHub. Try again in a minute." |
| Confirm destructive | name the consequence | "Pausing stops all reviews for acme. Members keep read access." |
| Success | past tense, one line | "Persona saved. The next run uses it." |

## 3. Color

One theme: **Dark + lavender.** Tokens are the source of truth — see
[`packages/ui/src/tokens.css`](../../packages/ui/src/tokens.css).
Every surface consumes them; the marketing site no longer ships its
own `:root` block (it imports the package tokens).

### Dark surface (every surface)

| Token | Value | Use |
|---|---|---|
| `--boop-bg` | `#111113` | page background — near-black |
| `--boop-surface` | `#161618` | cards, tables, modals |
| `--boop-surface-2` | `#1b1b1e` | raised cards, usage card, banners |
| `--boop-surface-3` | `#1e1e21` | inputs, hover, search trigger |
| `--boop-border` | `#29292d` | default 1px border |
| `--boop-border-strong` | `#303035` | inset border on active nav, icon buttons |
| `--boop-border-soft` | `#252529` | row separators inside surfaces |
| `--boop-fg` | `#f4f4f5` | primary text |
| `--boop-fg-strong` | `#efeff1` | h1/h2 |
| `--boop-fg-soft` | `#d7d7db` | secondary text |
| `--boop-fg-muted` | `#93939b` | tertiary, breadcrumbs, nav labels |
| `--boop-fg-faint` | `#6f6f76` | timestamps, placeholders |
| `--boop-fg-disabled` | `#55555c` | disabled controls |
| `--boop-accent` | `#8977df` | primary accent — lavender |
| `--boop-accent-strong` | `#7869c2` | gradient stop for primary buttons |
| `--boop-accent-softer` | `#6759ae` | gradient stop for primary buttons |
| `--boop-accent-ink` | `#faf9ff` | text on accent |
| `--boop-accent-soft` | `#211f2a` | selected row wash |
| `--boop-accent-wash` | `#2d2c33` | banner/header gradient border |
| `--boop-accent-on-soft` | `#a59beb` | accent text on accent-soft |
| `--boop-blocking` | `#c76f58` | 🔴 blocking finding / failed run |
| `--boop-followup` | `#d0ae5c` | 🟡 follow-up / warning |
| `--boop-optional` | `#6cc393` | 🟢 optional / succeeded |
| `--boop-info` | `#6c98e0` | running, neutral notice |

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

### Marketing override (deprecated)

The previous Paper theme (warm cream `#faf7f2` + fawn `#b4651d`) is
no longer the default. The override is preserved at `:root[data-theme="paper"]`
inside the package tokens for any future use; the marketing site no
longer flips it.

## 4. Typography

Two families, loaded as variable fonts with system fallbacks.

| Role | Font | Fallback |
|---|---|---|
| UI + display | **Inter** | `-apple-system, "Segoe UI", sans-serif` |
| Code + data | **JetBrains Mono** | `ui-monospace, "SF Mono", Menlo, monospace` |

Apps set the variables through `next/font/google`; the marketing site
does the same. Exposed CSS variables: `--boop-font-ui`,
`--boop-font-mono`. The marketing site additionally exposes the
un-prefixed `--font-ui` / `--font-mono` for its existing
`globals.css` rules.

Scale (rem, base 16) — apps are dense, the marketing site uses the
upper end:

| Token | Size | Use |
|---|---|---|
| `2xs` | 8px | micro labels, table column headers |
| `xs` | 9px | timestamps, captions |
| `sm` | 10px | secondary text, table cells |
| `md` | 11px | default body in the apps |
| `lg` | 15px | body in the marketing site |
| `xl` | 18px | h3 in the marketing site |
| `2xl` | 20px | page titles (apps + landing) |
| `3xl` | 23px | kpi values |
| (landing only) | 30 / 34 / 46px | h2, h1 mobile, h1 desktop |

Rules:

- One `h1` per page. Landing gets one display `h1`.
- Numeric columns in tables use `code` (mono aligns digits).
- Bold is 600. Nothing uses 700+.
- Line length on the landing page: 60ch max for prose blocks.

## 5. Space, radius, elevation

- **Grid:** 4px base. Spacing tokens: `4, 8, 12, 16, 24, 32, 48, 64`.
- **Page gutter:** 24px mobile, 48px desktop. Max content width:
  1120px (landing), 1280px (apps).
- **Radius:** `4` inputs, `6` buttons + badges, `8` cards + modals,
  `10` large surfaces, `999` pills + toggles.
- **Elevation:** one level only on the dark surface —
  `0 1px 2px rgba(0,0,0,0.24), 0 4px 16px rgba(0,0,0,0.32)` on cards
  and popovers. No stacked shadows. Larger surfaces get
  `0 12px 35px rgba(0,0,0,0.32)`.
- **Density:** apps default to compact tables (36–50px rows). The
  landing page breathes; the apps work.

## 6. Iconography and emoji

- UI icons: 14–18px stroke style, `1.7` stroke width, `linecap/linejoin: round`
  (inline SVG components in the apps; the marketing site keeps a
  minimal set in its `globals.css`).
- Emoji is brand chrome, not an icon system. Licensed uses:

| Emoji | Where |
|---|---|
| 🐾 | wordmark, loading states, empty-state mascot, status-thread references |
| 🦴 | success celebrations (run succeeded, setup done) |
| 👀 | "watching / in progress" where it echoes the GitHub reaction mode |
| 🔴 🟡 🟢 | finding tiers — always with the tier word next to it |
| ❌ | failure states |

- Emoji never appears inside: finding bodies, table cells of data,
  form labels, error messages, buttons. This mirrors the product's own
  contract (no emoji in inline comment bodies).

## 7. Components

### 7.1 Base set (now living in `@boop/ui`)

The full set ships from `packages/ui/src/`. Apps import from
`@boop/ui`. The list:

| Component | Notes |
|---|---|
| `AppShell` | 234px sidebar + main pane. The workspace switcher, primary nav, optional section, usage card, and user row all live in this primitive. |
| `Topbar` | 59px-tall breadcrumbs + right-side actions. |
| `Surface`, `SurfaceHeaderTitle` | the standard card. `tone="danger"` tints the title. |
| `Button` | `primary` (gradient lavender) / `secondary` / `danger` / `ghost`, `sm` and `md`. |
| `IconButton` | 25×25 / 28×28 quiet button. |
| `Toggle` | 29×17 pill switch. |
| `Tabs` | underline-style tabs with 1px accent indicator. |
| `FilterPills` | the "All runs / Needs attention" pattern. |
| `EmptyState` | title + description + action + optional image. |
| `Toast` | bottom-right 310×62 dark surface. |
| `KpiCard` | gradient card with optional icon, big mono value, trend chip. |
| `RunStatusBadge` | dot+label, status-colored border. |
| `PrStatusBadge` | same as `RunStatusBadge`; spec-keyed. |
| `DataTable` | bordered surface, dark header, Export-CSV button. |
| `CostTable` | the cost-shaped table. |
| `ConfigForm` | zod-driven form, dark + gradient primary. |
| `SecretInput` | write-only password field. |
| `TimeRangePicker` | preset chips with dark + accent-soft active state. |
| `RoleGate` | invisible server gate. |
| `FeedbackForm` | rating dots in `--boop-accent`, generic payload shape. |
| `charts` | `TimeSeriesChart` / `BarSeriesChart` / `DonutChart` with the new palette. |
| `SpendingBar` | the spend/usage bar. |
| `BarChart` / `DonutLarge` | the larger chart visualizations (prototype mirror). |
| `Avatar`, `LangDot` | identity primitives. |
| `FindingRow`, `ReviewRow`, `MemberRow`, `RepoCard`, `HealthRow` | the list primitives. |
| `Input` | the dark text input. |
| `csv` | `toCsvMatrix` + `downloadCsvFile` utilities. |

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
