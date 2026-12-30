# Styleguide

> The brand and the design tokens. Every screen in the three
> surfaces consumes from this page and nothing else. When a
> screen needs a value that is not here, add it here first.
>
> **Revision 4** is the rebrand onto Tailwind CSS v4 + shadcn/ui. Two
> themes — Alabaster Light and Obsidian Dark — both live on every
> BoopPr surface (booppr.com, app.booppr.com, admin.booppr.com). The
> identity is Boop Violet `#8B5CF6` plus PR Pass Mint `#10B981`. The
> marketing site carries the rendered pug mascots; the apps carry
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

The theme starts dark and can be overridden per surface; the choice
persists. The system preference is deliberately not consulted: the
provider leaves `enableSystem` off, so the toggle never offers it and
there is no second, dead setting. **Dark is the default** because the
product shipped dark for two years, and a reader who never touches the
toggle keeps what they had.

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

|                |                                                                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Product name   | **BoopPr** (the GitHub App, the website, the wordmark)                                                                                                |
| Internal name  | `boop` (repo, packages, images)                                                                                                                       |
| Tagline        | Line-by-line review for every pull request.                                                                                                           |
| Mark           | The Boop pug (see §1.1): the rendered art on the marketing site, the vector `head` in chrome. No emoji; the favicon uses the rendered `boop-default`. |
| One-line pitch | Boop reads your PR and leaves the findings on the table.                                                                                              |

### 1.1 The mascot (Boop, the pug)

Qodo's lesson is that a drawn character carries "lightness" better
than any adjective. BoopPr has the best mascot on the market — own
it, with rules.

There are **two Boops**, and which one appears where is a rule, not a
preference.

- **The rendered pug** — a 3D low-poly render with real transparency:
  cream-fawn coat, chocolate-brown ears and muzzle mask, a Boop Violet
  collar, and a PR Pass Mint check medal. The set lives in
  [`assets/`](./assets/), and `assets/boop-default.png` is the character
  reference for every variation. It lives on the **marketing site only**.
- **The vector pug** — geometric, resolution-independent, themeable. It is
  the **app** Boop: the workspace switcher mark, the nav lockup, the empty
  states, the brand kit. It ships as
  [`packages/ui/src/brand/mascot.tsx`](../../packages/ui/src/brand/mascot.tsx),
  not as a file.

Why the split: the rendered set is display art — it cannot theme and is
too heavy for chrome, where the vector is legible at 29px and correct in
both themes. The marketing site keeps the pug people recognise; the
consoles get one that is correct everywhere.

- **Asset registry** — canonical file per state:

| State                         | Canonical file          | Ships in                                     |
| ----------------------------- | ----------------------- | -------------------------------------------- |
| `hero` — PR bubble + wordmark | `boop-default.png`      | landing hero photo card, favicon             |
| `wag` — success               | `boop-celebrate.png`    | save success, first-run toast                |
| `sniff` — in progress         | `boop-search.png`       | loading, in-flight run, provisioning         |
| `think` — synthesising        | `boop-thinking.png`     | queued states                                |
| `scout` — sniffing around     | `boop-sniff.png`        | re-review in progress                        |
| `ears-down` — failure         | `boop-sad.png`          | failed run, page error, 404                  |
| `ears-down` — rough failure   | `boop-very-sad.png`     | destructive-action consequences              |
| `ears-down` — worst failure   | `boop-ultimate-sad.png` | offboard / unrecoverable states              |
| `peek` — empty states         | `boop-popup.png`        | empty runs/PRs/invoices, CTA peek            |
| `paw-shake` — welcome         | `boop-wave.png`         | onboarding done, invite sent, tenant created |
| `sleep` — paused              | `boop-sleep.png`        | paused tenant, daily-cap notice              |
| `point` — CTA                 | `boop-point.png`        | "add a repo" nudges                          |
| `magnify` — reviewing         | `boop-focused.png`      | run detail in-flight, docs                   |

Every state is one file — there are no alternates. Generation prompts and
the consistency workflow live in [mascot-prompts.md](./mascot-prompts.md).
New states join this table explicitly — no ad-hoc art.

What ships today: `boop-default.png` (hero + favicon) and `boop-popup.png`
are copied into `apps/web-site/public/assets/`; every other state is
registered for when its page lands. The apps use the **vector** pug
(below) and do not touch these files.

- **Serving:** the sources are 800×873 PNG. Ship the 600px derivative
  (`boop-<state>-600.webp`, with `boop-<state>-600.png` as the fallback
  format) — the hero's 300px slot then renders at 2x. The transparency
  means the art sits straight on the canvas in both themes; there is no
  plate and no matte to paint behind it.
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

This governs alongside the voice rule "dog, lightly": the drawing
carries the character, so the copy does not have to. Nothing in the
product claims warmth as a feature — a reader buys the findings, not
the dog.

What the copy is for, in order of importance:

1. **Specific.** Every claim names a number or a mechanism: eight
   inline comments, one to three minutes, a commit SHA. "Loyal,"
   "friendly," and "best friend" describe an attitude and promise
   nothing a reviewer can check.
2. **Honest.** Say "probably breaks," never "definitely breaks." The
   site makes the same kind of promises the review does — specific and
   kept.
3. **Plain.** Short words. Short sentences. No adjective does work a
   noun or a number could do.
4. **Restrained.** One flourish per screen, maximum. The pug is a
   signature on the work, not the argument for it.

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
  light, `#6A5CA8` dark. The pre-rebrand border token measured 1.44:1
  and did not; the rebrand fixed it under the `--input` name.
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

## 6. Iconography

- UI icons: 14–18px stroke style, `1.7` stroke width, `linecap/linejoin: round`
  (inline SVG components in the apps; the marketing site keeps a
  minimal set in its `globals.css`).
- Brand chrome is the vector pug and lucide icons, never emoji:
  [`packages/ui/src/brand/mascot.tsx`](../../packages/ui/src/brand/mascot.tsx)
  carries the wordmark, loading states, the empty-state mascot, and
  status-thread references; success and failure states pair a lucide
  icon with the state word next to it.
- Emoji never appears in the product UI: not in tables, form labels,
  error messages, buttons, copy, comments, or as a status or rating
  glyph. This mirrors the product's own contract (no emoji in inline
  comment bodies).

## 7. Components

### 7.1 The two layers

**The shadcn registry** lives in `packages/ui/src/components/ui/`. These are
the stock shadcn/ui components, restyled only through the token layer —
they carry no Boop-specific colour of their own. alert, avatar, badge,
button, card, checkbox, code-block, collapsible, dialog, dropdown-menu,
input, label, select, skeleton, table, toggle, toggle-group, tooltip,
trace. `code-block` and `trace` are vendored Radix compositions for
review output and execution steps.

**The domain primitives** live in `packages/ui/src/<domain>/` and are built
on top of the registry. They carry the Boop-specific behaviour: the
generic sortable table with its CSV export, the run and PR status badges,
the stage timeline, the cost table, the secret input, the time-range
picker, the charts, and the app shell.

Two rules:

- **A domain primitive keeps its name, its props, and its `data-testid`
  across a restyle.** The e2e suite asserts on those ids as if they were
  API. A visual change is not allowed to move a test id.
- **A primitive used by one console only does not belong in `@boop/ui`.**
  It lives in that console.

### 7.2 The domain set

| Component                       | Group    | Notes                                                                                                                                                                                                                                                                                                              |
| ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AppShell`                      | new      | 234px sidebar + main pane. The workspace switcher, primary nav, optional sections, usage card, and user row all live in this primitive. The admin console mounts it at its root layout; the tenant console mounts it in the tenant segment layout, so `/login` and the signup pages render without console chrome. |
| `Topbar`                        | new      | 59px-tall breadcrumbs + right-side actions.                                                                                                                                                                                                                                                                        |
| `Surface`, `SurfaceHeaderTitle` | new      | the standard card, over the shadcn `Card`. `tone="danger"` tints the title.                                                                                                                                                                                                                                        |
| `Button`                        | new      | `primary` / `secondary` / `danger` / `ghost`, `sm` and `md`; `loading` keeps the control at full strength with a spinner, `aria-busy`, and an optional `loadingLabel` swap.                                                                                                                                        |
| `IconButton`                    | new      | 24×24 / 32×32 quiet icon button (`sm` / `md`), with an optional `active` toggle state that sets `aria-pressed`.                                                                                                                                                                                                    |
| `Tabs`                          | new      | underline-style tabs with 1px accent indicator.                                                                                                                                                                                                                                                                    |
| `EmptyState`                    | new      | title + description + action + optional image.                                                                                                                                                                                                                                                                     |
| `Avatar`                        | new      | identity chip: initials or image, seven sizes from 17px to 40px.                                                                                                                                                                                                                                                   |
| `KpiCard`                       | original | gradient card with an optional icon, a big mono value, a delta chip, and a sparkline.                                                                                                                                                                                                                              |
| `RunStatusBadge`                | original | icon+label, status-coloured border; `audience` switches the operator wire words for the tenant's three live words.                                                                                                                                                                                                 |
| `PrStatusBadge`                 | original | icon+label, filled per state; the tracked-PR review status, spec-keyed.                                                                                                                                                                                                                                            |
| `DataTable`                     | original | bordered surface, header, Export-CSV button; `loading` renders skeleton rows inside the table frame while rows are empty, and keeps populated rows visible during a reload.                                                                                                                                        |
| `CostTable`                     | original | the cost-shaped table.                                                                                                                                                                                                                                                                                             |
| `SecretInput`                   | original | write-only password field.                                                                                                                                                                                                                                                                                         |
| `TimeRangePicker`               | original | preset chips with the muted active state.                                                                                                                                                                                                                                                                          |
| `FeedbackForm`                  | original | rating dots, generic payload shape.                                                                                                                                                                                                                                                                                |
| `charts`                        | original | `TimeSeriesChart` / `BarSeriesChart`. Hand-rolled SVG, **not** the shadcn chart block, which would pull `recharts` for output the repo already has.                                                                                                                                                                |
| `SpendingBar`                   | new      | the spend/usage bar. Also the bar inside the `AppShell` usage card.                                                                                                                                                                                                                                                |
| `Input`                         | new      | the text input.                                                                                                                                                                                                                                                                                                    |
| `csv`                           | original | `toCsvMatrix` + `downloadCsvFile` utilities.                                                                                                                                                                                                                                                                       |     |
| `AcceptanceStrip`               | new      | a goal's criteria, each one's result, the threshold it was measured against, and the confidence as a percentage (BOOP-552, BOOP-556).                                                                                                                                                                              |

Every row above is rendered somewhere in the three web surfaces (the
shells count: `AppShell` is what uses `IconButton`). BOOP-495 deleted
the primitives no page reached (`BarChart`, `DonutLarge`, `DonutChart`,
`ConfigForm`, `FilterPills`, `FindingRow`, `HealthRow`, `LangDot`,
`MemberRow`, `RepoCard`, `ReviewRow`, `RoleGate`, `StatusDot`, `Toast`)
and the registry files only they carried, so the catalog is what the
product renders rather than what it once planned. The registry `Toggle`
stays exported from the barrel, but no console page reaches it directly;
the consoles use `ToggleGroup` and the `active` state on `IconButton`.

### 7.3 The acceptance strip

`AcceptanceStrip` (`packages/ui/src/acceptance-strip/`) renders a goal's
criteria and how each one came out. It is a domain primitive: the same
strip on both consoles is the point, so the threshold a result was
measured against is shown the same way on both. The tenant console
renders it on the pull request hub, the run detail's Summary tab, and the
goal's Progress tab (BOOP-556); each criterion's evidence is shown under
the question and the question wraps rather than truncates at 390px.

**The threshold is on the strip.** "Met" without the bar it cleared is a
verdict the reader has to take on trust, so the measurement line carries
the threshold next to the confidence.

**The confidence is a percentage, not a decimal.** "80.4%" reads; "0.804"
makes the reader do the arithmetic first, which is the thing the strip
exists to remove. One decimal place, and the trailing ".0" is dropped, so
0.8 reads as "80%" and a result that cleared the bar by a hair does not
look identical to the bar itself.

**The accessible name says what the number is.** The visible percentage is
hidden from assistive technology and a screen-reader-only sentence takes its
place: "confidence 80.4% measured against a threshold of 80%". The visible
text carries the same information, and the sentence says what it is.

**The outcome follows the receiver's `met` verdict for a measured
criterion.** The API sends `met` as a required boolean, computed in float64
precision; the strip checks for an absent or non-finite `confidence` first
so an unmeasured criterion is never misreported as failed even when the API
sends `met: false`. For a measured criterion, `met` is authoritative —
re-deriving from the wire confidence would disagree on a borderline value
that rounds up to the threshold — and the strip falls back to comparing
confidence against the threshold only when `met` is absent.

**The dimension is the criterion's identity.** A criterion list holds one
criterion per dimension: the definition schema refuses a list that carries
one twice, because two criteria sharing a dimension would share a React key
and a test id. The strip numbers a repeated dimension, so a caller that
bypasses the schema still gets rows that do not collide, and the label map
it reads is frozen, because a caller that could write to it would change
what every strip on the page renders.

**The bounds are the platform's.** A tenant may set a criterion's threshold
between 0.5 and 0.95, and a criterion that carries no threshold of its own
inherits 0.8. The dimension, the stage structure and the wording of a
platform-owned criterion are the platform's. The bounds live in the
runner's threshold table (`apps/runner/src/lib/decisions/policy.ts`), are
enforced in the receiver store (`apps/receiver/internal/store/bounds.go`,
`verdicts.go`), and are published in `apps/api/openapi.yaml`
(`CriterionThreshold`, `ThresholdBounds`, and `override_bounds` on
`TenantSummary`).

**The routing override bounds are the platform's.** A tenant may disable a
platform-enabled routing row; a tenant may not repoint a routing row at a
different profile, override platform-owned app-management events with no
profile (`installation`, `installation_repositories`), enable a
platform-disabled row (such as `issues`), add unknown event rows, or add a
stage. These bounds are enforced in `apps/receiver/internal/store/routing.go`
(`store.ErrRoutingBoundViolation`) and published in `apps/api/openapi.yaml`
(`RoutingBounds` inside `TenantOverrideBounds`).

### 7.4 The criterion vocabulary

A criterion has two halves: the question the tenant writes, and the
dimension behind it that the engine evaluates. The dimension is
platform-fixed, and the list is closed.

The list is the engine's (`apps/runner/src/lib/decisions/criteria.ts`),
and this table is its console-side mirror. The runner's contract test
reads this table and fails when the two drift.

| Dimension           | What the engine reads                                          | What a met answer means                                     |
| ------------------- | -------------------------------------------------------------- | ----------------------------------------------------------- |
| `ticket-completion` | the ticket the change claims to deliver, and the change itself | the change delivers what the ticket asked for               |
| `code-correctness`  | the change, and the evidence the review gathered about it      | the change is correct and safe to merge                     |
| `change-clarity`    | the change, and the way it is written                          | a reader can follow the change without asking what it does  |
| `context-readiness` | the agent's context at the point the stage runs                | the inputs the stage needs are in the agent's context       |
| `review-coverage`   | what the review read, and what it skipped                      | the review read everything it had to read                   |
| `finding-severity`  | the finding, and the code it points at                         | the severity assigned to the finding fits what it points at |

## 8. Accessibility

- WCAG AA contrast, measured per token pair in §3 and re-measured by the
  test suite so a token change cannot silently break a pair.
- Every status and tier has a word or a shape next to the color.
- States: every interactive control ships default, hover, focus,
  active (pressed), disabled, and the states that apply to it: loading
  when the action is async, error when it takes input, selected when it
  can be selected. Hover and selected paint `--accent` with
  `--accent-foreground`; pressed uses the same pair at a stronger step;
  focus paints `--ring`; error paints `--destructive`. A state no caller
  can reach is not shipped.
- Focus rings: a 3px ring in `--ring` at full opacity, never removed and
  never a translucent one. One focus signature for every control: the
  registry components, the domain primitives and the app chrome all
  paint it the same way. A table header draws it inside the cell,
  because the table scrolls inside its own container and an outer ring
  is clipped at the table's edge.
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
- Stock photography. A rendered pug in a console — the app Boop is the
  vector, and the rendered set ships on the marketing site only (§1.1).
- Carousels. Anywhere.
- Interstitials between signup and the product.
- Cookie banners before consent tooling exists (no trackers on the
  landing page at launch; add the banner when analytics lands).
- A "AI-powered" badge. The product speaks for itself.
