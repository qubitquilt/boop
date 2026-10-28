# Styleguide

> The brand and the design tokens. Every screen in the three
> surfaces consumes from this page and nothing else. When a
> screen needs a value that is not here, add it here first.
>
> **Revision 4** is the rebrand onto Tailwind CSS v4 + shadcn/ui. Two
> themes — Alabaster Light and Obsidian Dark — both live on every
> BoopPr surface (booppr.com, app.booppr.com, admin.booppr.com). The
> identity is Boop Violet `#8B5CF6` plus PR Pass Mint `#10B981`. The
> marketing site carries the photographic pug mascots; the apps carry
> the vector pug.
>
> The token table in §3 is **generated**, not typed. `packages/ui/src/tokens.source.ts`
> is the only place a colour is written by hand; `packages/ui/scripts/gen-theme.ts`
> emits `packages/ui/src/tokens.css`, the brand-kit palette, and the
> shadcn registry item from it. If a value here disagrees with the CSS,
> the CSS is right and this page is stale.

## 0. Design direction

Two themes, one identity. The source is
[`packages/ui/src/tokens.source.ts`](../../packages/ui/src/tokens.source.ts);
the CSS it generates is
[`packages/ui/src/tokens.css`](../../packages/ui/src/tokens.css). The apps
and the marketing site both load the generated CSS and nothing else.

| Surface                       | Theme         | Notes                                  |
| ----------------------------- | ------------- | -------------------------------------- |
| `booppr.com` (marketing)      | Light or Dark | Same canvas as the apps. Mascots stay. |
| `app.booppr.com` (tenant)     | Light or Dark |                                        |
| `admin.booppr.com` (platform) | Light or Dark |                                        |

The theme follows the reader's system preference and can be overridden per
surface; the choice persists. **Dark is the default** — the product shipped
dark for two years, and a reader who never touches the toggle keeps what
they had.

The apps are dense on purpose: developers live here, density beats
decoration. The marketing site breathes, but on the same canvas. The voice
(booppr.com/styleguide.md §2) stays the same — only the visual language
changed.

### 0.1 The implementation layer

Tailwind CSS v4 and shadcn/ui. The shadcn registry components live in
`packages/ui/src/components/ui/` and the domain primitives are built on top
of them. Two rules keep the layer honest:

- **The token file is the contract.** A component reads a CSS variable; it
  does not hardcode a colour. Tailwind utilities (`bg-primary`,
  `text-muted-foreground`) resolve to those variables.
- **The generated token file is the only source.** A hex written by hand
  anywhere else is a bug, and the drift check in CI fails the build on it.

### 0.2 What it looks like

Reference captures are in [`assets/rebrand/`](./assets/rebrand/) — the
marketing site, the admin welcome page and runs split view, the brand
kit, and the tenant console, in both themes.

| Marketing                                                                         | Admin runs                                                                             | Brand kit                                                                        |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| ![The marketing site in the dark theme](./assets/rebrand/site-dark.png)           | ![The admin runs split view](./assets/rebrand/admin-runs-dark.png)                     | ![The brand kit](./assets/rebrand/admin-brand-kit.png)                           |
| ![The marketing site in the light theme](./assets/rebrand/site-light.png)         | ![The admin runs split view in the light theme](./assets/rebrand/admin-runs-light.png) | ![The tenant console in the light theme](./assets/rebrand/tenant-home-light.png) |
| ![The admin welcome page in the dark theme](./assets/rebrand/admin-home-dark.png) | ![The admin welcome page in the light theme](./assets/rebrand/admin-home-light.png)    | ![The tenant console in the dark theme](./assets/rebrand/tenant-home-dark.png)   |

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

There are **two Boops**, and which one appears where is a rule, not a
preference.

- **The photographic pug** — flat vector sticker illustration, cream-fawn
  coat, chocolate-brown floppy ears and muzzle mask, thick navy outlines,
  big glossy eyes, chibi proportions. `assets/boop-default.jpeg` is the
  character reference for every variation. It lives on the **marketing
  site only**.
- **The vector pug** — geometric, resolution-independent, themeable. It is
  the **app** Boop: the workspace switcher mark, the nav lockup, the empty
  states, the brand kit. It ships as
  [`packages/ui/src/brand/mascot.tsx`](../../packages/ui/src/brand/mascot.tsx),
  not as a file.

Why the split: the photographic set is baked JPEG with a white plate, which
cannot sit on a light canvas without a matte and cannot theme at all. The
vector has neither problem. The marketing site keeps the pug people already
recognise; the consoles get one that is legible at 29px and correct in both
themes.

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
are registered for future states. Both apps use the **vector** pug
instead (below).

- **Backgrounds:** the photographic set ships as JPEG with a baked white
  background. Blend modes do not fix a baked white plate on a dark
  canvas — `multiply` swallows the pug, `screen` keeps the plate — so
  the marketing site frames each mascot in `.mascot-wrap`, a warm
  cream (`#faf7f2`) matte that reads as a deliberate photo card
  (`apps/web-site/src/app/globals.css`). The apps do not use these
  JPEGs at all; they use the vector pug below.
- **Usage caps:** hero gets one mascot. Each app view gets at
  most one, in empty/error/loading states. Mascot never appears inside
  tables, findings, forms, or next to pricing.
- **Sizes:** 40px (nav lockup, inside the amber disc), 72px
  (empty states), 300px (hero).
- **Wordmark:** the hero art carries the "Boop" wordmark; every other
  state omits it. In app chrome, pair the mark with `BoopPr` in
  display weight.
- **The vector pug** — three variants, all from one component:
  `head` (the square app mark, 29–48px), `full` (the body with the PR
  checklist card, 180–310px, for empty states and the brand kit), and
  `outline` (the monoline blueprint, for the brand kit only). Its
  gradient ids are scoped with `useId()` — two instances on one page
  must not collide.
- **Square brand mark** — the vector `head` variant replaces
  `boop-mark.png`. It is the mark in the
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

Two themes: **Alabaster Light** and **Obsidian Dark.** Both are generated
from [`packages/ui/src/tokens.source.ts`](../../packages/ui/src/tokens.source.ts)
into [`packages/ui/src/tokens.css`](../../packages/ui/src/tokens.css) as
shadcn/ui CSS variables. Every surface consumes them; the marketing site
imports the package tokens and no longer ships its own `:root` block.

### 3.1 The roles

The shadcn names are canonical. A component reads them; a Tailwind utility
(`bg-primary`, `text-muted-foreground`) resolves to them.

| shadcn token               | Light     | Dark      | Use                                     |
| -------------------------- | --------- | --------- | --------------------------------------- |
| `--background`             | `#F8F7FC` | `#0B0914` | page background                         |
| `--foreground`             | `#18112B` | `#F3F0FF` | primary text                            |
| `--card`                   | `#FFFFFF` | `#130F24` | cards, tables, modals                   |
| `--card-foreground`        | `#18112B` | `#F3F0FF` | text on a card                          |
| `--popover`                | `#FFFFFF` | `#1E1836` | popovers, dropdowns, tooltips           |
| `--primary`                | `#7C3AED` | `#7C3AED` | the one primary action per screen       |
| `--primary-foreground`     | `#FFFFFF` | `#FFFFFF` | text on primary                         |
| `--secondary`              | `#F2EFFB` | `#1D1736` | raised surfaces, quiet buttons          |
| `--secondary-foreground`   | `#5B21B6` | `#C4B5FD` | text on secondary                       |
| `--muted`                  | `#F4F1FC` | `#18132B` | inputs, table headers                   |
| `--muted-foreground`       | `#5E547A` | `#9CA3AF` | tertiary text, nav labels, placeholders |
| `--accent`                 | `#EDE9FE` | `#241E3D` | hover and selected surfaces             |
| `--accent-foreground`      | `#4C1D95` | `#C4B5FD` | text on accent                          |
| `--success`                | `#10B981` | `#10B981` | PR Pass Mint — merged, passed, healthy  |
| `--success-foreground`     | `#047857` | `#34D399` | text on a success surface               |
| `--destructive`            | `#DC2626` | `#F87171` | failed runs, destructive actions        |
| `--destructive-foreground` | `#FFFFFF` | `#0B0914` | text on destructive                     |
| `--border`                 | `#E4DDF7` | `#261E42` | default 1px border                      |
| `--input`                  | `#8F7AC4` | `#6A5CA8` | form-field boundary                     |
| `--ring`                   | `#8B5CF6` | `#A78BFA` | focus ring                              |
| `--link`                   | `#6D28D9` | `#A78BFA` | links and brand-coloured text           |
| `--radius`                 | `0.25rem` | `0.25rem` | the radius scale root                   |

### 3.2 The three-role violet

**Boop Violet `#8B5CF6` is the identity colour.** It is the mascot's coat,
the swatch in the brand kit, the gradient stop, the focus ring. It is _not_
the button fill, because white on `#8B5CF6` measures **4.23:1** and the
button label needs 4.5:1.

One hue, three roles:

| Role        | Light     | Dark      | Reads as                              |
| ----------- | --------- | --------- | ------------------------------------- |
| `--primary` | `#7C3AED` | `#7C3AED` | a filled button — white label 5.70:1  |
| `--brand`   | `#8B5CF6` | `#8B5CF6` | the identity — mascot, swatch, ring   |
| `--link`    | `#6D28D9` | `#A78BFA` | brand-coloured text — 7.10:1 / 6.88:1 |

### 3.3 Mint is a semantic, not a surface

PR Pass Mint `#10B981` is the "PR passed, merged, healthy" colour. It is
`--success` / `--success-foreground`, and it is **never `--accent`**.

`--accent` keeps its shadcn meaning — the quiet panel colour that hover
and selected states paint. Overloading it with mint turns every dropdown
selection, every selected combobox row, and every switched-on toggle into
a mint block. Mint is a brand colour, not a state colour.

`--success-foreground` is theme-specific on purpose: `#047857` in light
(5.48:1 on white) and `#34D399` in dark (9.74:1 on the card). The bright
mint is a _fill_, not a text colour — `#10B981` as text on white measures
**2.59:1** and fails.

### 3.4 The finding tiers

The shadcn set has no slot for the finding tiers, so they are Boop
extensions. They carry meaning, so they get a text role, a tint, and a
border — and the text role is theme-specific, because one hue cannot
clear 4.5:1 on a near-white card and on a near-black one.

| Tier      | Light text | Dark text | Light tint | Dark tint |
| --------- | ---------- | --------- | ---------- | --------- |
| Blocking  | `#B4503C`  | `#D4785E` | `#FDF0ED`  | `#3A1F1A` |
| Follow-up | `#876617`  | `#D6B45F` | `#FBF5E4`  | `#332C17` |
| Optional  | `#2E7D52`  | `#5FBF87` | `#E9F6EE`  | `#16301F` |
| Info      | `#2C6FB5`  | `#6C98E0` | `#EBF2FC`  | `#17243A` |

The pre-rebrand tiers (`#c76f58`, `#d0ae5c`, `#6cc393`, `#6c98e0`) were
one value for both themes, and on the light canvas they measured
between 2.00:1 and 3.59:1. A tier is a signal; a signal you cannot
read is not one.

The tier dot is always rendered next to the tier word. Colour is never
the only signal (accessibility).

### 3.5 The legacy `--boop-*` names

The 36 primitives and every app page read `--boop-*` custom properties.
`tokens.css` keeps an alias block mapping each one onto the shadcn
contract, so the rebrand did not have to be a flag day.

The aliases are a migration path, not a destination. Every name retired
is one fewer thing that has to be kept in sync with the contract. The
alias table in `packages/ui/src/tokens.source.ts` holds the legacy names
**in use**, and nothing else, and the `theme-drift` check holds the
table to that: it fails when a read names a name the table does not
declare, and when the table holds a name nothing reads. The count goes
down as the migration advances, and the table comes down with it. The
pre-redesign `--boop-color-*` names are gone: the last read was in the
admin's charts, and it now names the contract directly.

The finding tiers are not part of this. `--boop-blocking`,
`--boop-followup` and `--boop-optional` carry meaning the shadcn set
has no slot for, and they keep their names.

### 3.6 Rules

- **Never tint whole sections red or green.** State lives in badges and
  dots, not in backgrounds.
- **Never write a hex in a component.** Read the token.
- Contrast floor: WCAG AA (4.5:1 body, 3:1 large text and UI boundaries).
  The pairs above were measured; the test suite re-measures them so a
  future token change cannot silently break a badge.
- `--input` clears 3:1 against its background (WCAG 1.4.11) — `#8F7AC4`
  light, `#6A5CA8` dark. The pre-rebrand `--boop-border-strong` measured
  1.44:1 and did not; the rebrand fixed it.
- `--ring` is violet in both themes. A focus indicator that changes colour
  when the theme toggles is a focus indicator that is not the same control
  any more.

## 4. Typography

Two families, loaded as variable fonts with system fallbacks.

| Role         | Font                           | Fallback                                                            |
| ------------ | ------------------------------ | ------------------------------------------------------------------- |
| UI + display | **Atkinson Hyperlegible Next** | `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif` |
| Code + data  | **Source Code Pro**            | `ui-monospace, "SF Mono", Menlo, monospace`                         |

**All three surfaces load both families through `next/font/google`.**
Each root layout declares `Atkinson_Hyperlegible_Next` and
`Source_Code_Pro` with a CSS variable and maps it onto the two token names:

| Variable           | Defined by        | Value                                         |
| ------------------ | ----------------- | --------------------------------------------- |
| `--boop-font-ui`   | every root layout | Atkinson Hyperlegible Next + the system stack |
| `--boop-font-mono` | every root layout | Source Code Pro + the system mono stack       |

### 4.1 Why Atkinson Hyperlegible Next and not Atkinson Hyperlegible

Atkinson Hyperlegible ships **only 400 and 700**. The apps declare 75 font
weights outside that range — 19×500, 19×550, 12×540, 9×600, 5×570, and a
scattering — and every one of them would be browser-synthesized on a
400-only face. Faux-bold on Atkinson is exactly the muddy rendering the
font was drawn to avoid.

Atkinson Hyperlegible Next is the same family with a real variable weight
axis, 200–800. The existing weight scale becomes real weights, the app
ships one font file instead of two, and nothing has to be re-weighted.

`next/font/google` 16.4.2 carries both families: Atkinson Hyperlegible
Next with the `wght` axis at 200–800, Source Code Pro at 200–900.

`tokens.css` also declares both with the system stacks as the value,
so anything reading the tokens without a layout (tests, a consumer of
`@boop/ui` alone) still renders real text. A root layout always wins over
the `:root` default because its value is an inline style on `<html>`.

`next/font` downloads at build time and self-hosts the files — there
is no runtime request to Google, and the Docker build stages need
network access (they already have it for `pnpm install`). The
marketing site keeps `--font-ui` / `--font-mono` as aliases for its
own `globals.css`.

**Never write `var(--boop-font-ui, <fallback>)` in app code.** The
variable always resolves; a second fallback in the `var()` only
hides the mistake where a component asks for a family that was never
loaded.

### 4.2 The scale

Dense, but nothing under 11px and 14px body. The scale is unchanged from
revision 3.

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
- **Radius:** the shadcn `--radius` root is `0.25rem` (4px), and the
  scale derives from it — `calc(var(--radius) - 4px)` for chips,
  `calc(var(--radius) - 2px)` for buttons, inputs, and badges, and
  the root for cards and modals. The `--boop-radius-*` names the apps
  read are those same steps under the names the components already
  used: `rounded-sm` and `var(--boop-radius-sm)` are the same
  corner, `rounded-md` and `var(--boop-radius-md)` are the same
  corner, and `var(--boop-radius)` is the root. **A component never
  hardcodes a radius.** A hardcoded `border-radius` breaks the scale
  the moment `--radius` moves.
  No _corner_ in the consoles is round: the pills, the badges, the
  toggles, and the avatars are all squared off, because a soft corner
  on a dense panel reads as a rounded rectangle and hides how much
  padding is around the content. A circle that is a circle — the
  donut chart, the language dot — is a shape, not a corner, and keeps
  its radius. The marketing site keeps its pill call-to-action
  buttons: the landing spec calls for them, and they are the site's
  own CSS rather than this scale.
  `--boop-radius-pill` is gone: nothing is a pill any more, and a
  token that promised a round corner would only invite one back.
- **Padding inside a card:** the card body is padded by
  `--boop-surface-inset` (16px), and the header bar is a flex row
  with 16px of horizontal and 12px of vertical padding. A table
  inside a card is full-bleed: the card is the only frame, and the
  rows carry their own inset so the text lines up with the header
  above it. **One rule, both consoles** — a table is never inset
  inside a second frame, and the inset has one owner: the token.
- **Elevation:** one level only — `0 1px 2px rgba(0,0,0,0.24),
0 4px 16px rgba(0,0,0,0.32)` on cards and popovers in dark, and
  `0 1px 2px rgba(16,12,40,0.06), 0 4px 16px rgba(16,12,40,0.08)` in
  light. No stacked shadows. Larger surfaces get `0 12px 35px`.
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

### 7.1 The two layers

**The shadcn registry** lives in `packages/ui/src/components/ui/`. These are
the stock shadcn/ui components, restyled only through the token layer —
they carry no Boop-specific colour of their own. button, card, input,
badge, table, tabs, select, dialog, sheet, dropdown-menu, tooltip,
alert, separator, avatar, scroll-area, skeleton, toggle-group, label,
switch, checkbox, popover, sonner, sidebar.

**The domain primitives** live in `packages/ui/src/<domain>/` and are built
on top of the registry. They carry the Boop-specific behaviour: the
generic sortable table with its CSV export, the run and PR status badges,
the stage timeline, the cost table, the config form, the secret input, the
time-range picker, the charts, and the app shell.

Two rules:

- **A domain primitive keeps its name, its props, and its `data-testid`
  across a restyle.** The e2e suite asserts on those ids as if they were
  API. A visual change is not allowed to move a test id.
- **A primitive used by one console only does not belong in `@boop/ui`.**
  It lives in that console.

### 7.2 The domain set

| Component                                                       | Group    | Notes                                                                                                                                                                   |
| --------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AppShell`                                                      | new      | 234px sidebar + main pane. The workspace switcher, primary nav, optional sections, usage card, and user row all live in this primitive. Both apps mount it at the root. |
| `Topbar`                                                        | new      | 59px-tall breadcrumbs + right-side actions.                                                                                                                             |
| `Surface`, `SurfaceHeaderTitle`                                 | new      | the standard card, over the shadcn `Card`. `tone="danger"` tints the title.                                                                                             |
| `Button`                                                        | new      | `primary` / `secondary` / `danger` / `ghost`, `sm` and `md`.                                                                                                            |
| `IconButton`                                                    | new      | 25×25 / 28×28 quiet button.                                                                                                                                             |
| `Toggle`                                                        | new      | 29×17 switch.                                                                                                                                                           |
| `Tabs`                                                          | new      | underline-style tabs with 1px accent indicator.                                                                                                                         |
| `FilterPills`                                                   | new      | the "All runs / Needs attention" pattern.                                                                                                                               |
| `EmptyState`                                                    | new      | title + description + action + optional image.                                                                                                                          |
| `Toast`                                                         | new      | bottom-right 310×62 surface.                                                                                                                                            |
| `StatusDot`                                                     | new      | the standalone status glyph behind the badges.                                                                                                                          |
| `KpiCard`                                                       | original | gradient card with optional icon, big mono value, trend chip.                                                                                                           |
| `RunStatusBadge`                                                | original | dot+label, status-colored border.                                                                                                                                       |
| `PrStatusBadge`                                                 | original | same as `RunStatusBadge`; spec-keyed.                                                                                                                                   |
| `DataTable`                                                     | original | bordered surface, header, Export-CSV button.                                                                                                                            |
| `CostTable`                                                     | original | the cost-shaped table.                                                                                                                                                  |
| `ConfigForm`                                                    | original | zod-driven form.                                                                                                                                                        |
| `SecretInput`                                                   | original | write-only password field.                                                                                                                                              |
| `TimeRangePicker`                                               | original | preset chips with the muted active state.                                                                                                                               |
| `RoleGate`                                                      | original | invisible server gate.                                                                                                                                                  |
| `FeedbackForm`                                                  | original | rating dots, generic payload shape.                                                                                                                                     |
| `charts`                                                        | original | `TimeSeriesChart` / `BarSeriesChart` / `DonutChart`. Hand-rolled SVG — **not** the shadcn chart block, which would pull `recharts` for output the repo already has.     |
| `SpendingBar`                                                   | new      | the spend/usage bar. Also the bar inside the `AppShell` usage card.                                                                                                     |
| `BarChart` / `DonutLarge`                                       | new      | the larger presentational charts.                                                                                                                                       |
| `Avatar`, `LangDot`                                             | new      | identity primitives.                                                                                                                                                    |
| `FindingRow`, `ReviewRow`, `MemberRow`, `RepoCard`, `HealthRow` | new      | the list primitives.                                                                                                                                                    |
| `Input`                                                         | new      | the text input.                                                                                                                                                         |
| `csv`                                                           | original | `toCsvMatrix` + `downloadCsvFile` utilities.                                                                                                                            |

`BarChart` / `DonutLarge` are a presentational pair, not a second
generation of the `charts` trio. The `charts` exports take
already-bucketed series for the reports and metrics pages; the
presentational pair carries gradient fills and a center-label donut
for styled summary surfaces. Pick by job.

## 8. Accessibility

- WCAG AA contrast, measured per token pair in §3 and re-measured by the
  test suite so a token change cannot silently break a pair.
- Every status and tier has a word or a shape next to the color.
- Focus rings: 2px `--ring` outline, 2px offset, never removed. The ring
  is violet in both themes.
- Form-field boundaries clear 3:1 (WCAG 1.4.11) — `--input`.
- All interactive targets ≥ 28×28 (apps) / 44×44 (marketing).
- `prefers-reduced-motion`: kill the pulse on running badges; no
  parallax anywhere, ever.
- Keyboard: full tab order on tables (row actions via menu), modals
  trap focus, `Esc` closes.
- The theme toggle is a real control with a label. The theme is not
  communicated by colour alone.

## 9. What we never ship

- Gradient hero backgrounds, glassmorphism, floating cards at angles.
- Stock photography or 3D mascot renders of a pug.
- Carousels. Anywhere.
- Interstitials between signup and the product.
- Cookie banners before consent tooling exists (no trackers on the
  landing page at launch; add the banner when analytics lands).
- A "AI-powered" badge. The product speaks for itself.
