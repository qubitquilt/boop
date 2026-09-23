# Styleguide

> The brand and the design tokens. Every screen in the three surfaces
> consumes from this page and nothing else. When a screen needs a
> value that is not here, add it here first.
>
> Revision 2 adds the consolidated design direction from three
> reference sites and the mascot system. Tokens below already reflect
> it.

## 0. Design direction (consolidated)

Three references, one take from each. Anything new must fit all three.

| Reference | What to take | Where it shows |
|---|---|---|
| **[macroscope.com](https://macroscope.com)** | Editorial flow on a light canvas. Airy hero, frosted-glass cards, big grotesque headline, dithered illustration, black pill CTA. | Landing page structure, hero treatment, card surfaces |
| **[qodo.ai](https://www.qodo.ai)** | A real mascot character. Hand-drawn, lightly comic, used with restraint. Two-tone headline (second line in brand accent). Mono uppercase micro-labels. | The Boop pug illustrations, hero tone-lock, section eyebrow labels |
| **[coderabbit.ai](https://www.coderabbit.ai)** | Cleanness of structure. Numbered sections (`01 Review`, `02 …`), each a border-tidy card holding real product UI. Product-as-content, no marketing art. | Section numbering, the artifact carousel, table/grid discipline |

Synthesis rule: **Macroscope's light canvas, Qodo's character,
CodeRabbit's discipline.** The hero carries the mascot and the wash.
Every section after the hero is a numbered card holding the actual
product — a review summary, a findings table, the pricing ladder.
Illustration is for the mascot and the hero wash only; everything
else is real UI.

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
  background. On white cards that is invisible; on the paper-cream
  wash it shows as a square. Finals for non-white surfaces need a
  transparent-PNG re-export; prototypes blend with
  `mix-blend-mode: multiply` (see `prototypes/boop.css`).
- **Usage caps:** hero gets one mascot. Each app view gets at most
  one, in empty/error/loading states. Mascot never appears inside
  tables, findings, forms, or next to pricing.
- **Sizes:** 34px (nav lockup), 72px (empty states), 300px (hero).
- **Wordmark:** the hero art carries the "Boop" wordmark; every other
  state omits it. In app chrome, pair the mark with `BoopPr` in
  display weight.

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

Two themes: **Paper** (light, default everywhere) and **Ink** (dark,
tenant + admin apps only, user preference). The marketing site ships
Paper only.

### Paper theme (default)

| Token | Hex | Use |
|---|---|---|
| `bg` | `#FAF7F2` | page background — warm paper, not white |
| `bg-raised` | `#FFFFFF` | cards, tables, modals |
| `bg-sunken` | `#F3EEE7` | code blocks, table stripe, wells |
| `ink` | `#1C1917` | primary text |
| `ink-soft` | `#57534E` | secondary text |
| `ink-faint` | `#A8A29E` | placeholders, timestamps |
| `line` | `#E7E0D5` | borders, dividers |
| `accent` | `#B4651D` | pug fawn — links, primary buttons, focus rings |
| `accent-ink` | `#FFFFFF` | text on accent |
| `accent-soft` | `#F7E8DA` | accent wash — selected rows, badge tint |

### Ink theme (dark)

| Token | Hex | Use |
|---|---|---|
| `bg` | `#191614` | page background |
| `bg-raised` | `#221E1B` | cards, tables, modals |
| `bg-sunken` | `#141110` | code blocks, wells |
| `ink` | `#F5F1EA` | primary text |
| `ink-soft` | `#B8B0A6` | secondary text |
| `ink-faint` | `#6E675F` | placeholders |
| `line` | `#38322D` | borders |
| `accent` | `#E08A3C` | fawn, lifted for contrast |
| `accent-ink` | `#1C1917` | text on accent |
| `accent-soft` | `#3A2A1A` | accent wash |

### Semantic colors (same in both themes)

| Token | Hex | Use |
|---|---|---|
| `blocking` | `#D64545` | 🔴 Blocking findings, failed runs, danger buttons |
| `followup` | `#E8912D` | 🟡 Follow-up findings, warnings |
| `optional` | `#4C9F70` | 🟢 Optional findings, succeeded runs |
| `info` | `#4A7FB5` | running state, neutral notices |

Status mapping (runs): `pending` → `ink-faint`, `running` → `info`,
`succeeded` → `optional`, `failed` → `blocking`, `canceled` →
`ink-soft`.

Tier mapping (findings): Blocking → `blocking`, Follow-up →
`followup`, Optional → `optional`. The tier dot is always rendered —
color is never the only signal (accessibility).

Rules:

- `accent` is the only warm brand color in UI. It marks the one
  primary action per screen.
- Never tint whole sections red or green. State lives in badges and
  dots, not in backgrounds.
- Contrast floor: WCAG AA (4.5:1 body, 3:1 large text). The pairs
  above already pass.

## 4. Typography

Two families, loaded as variable fonts with system fallbacks.

| Role | Font | Fallback |
|---|---|---|
| UI + display | **Inter** | `-apple-system, "Segoe UI", sans-serif` |
| Code + data | **JetBrains Mono** | `ui-monospace, "SF Mono", Menlo, monospace` |

Scale (rem, base 16):

| Token | Size / line | Weight | Use |
|---|---|---|---|
| `display` | 44 / 48 | 650 | landing hero only |
| `h1` | 30 / 36 | 650 | page titles |
| `h2` | 22 / 28 | 600 | section titles, card headers |
| `h3` | 17 / 24 | 600 | sub-sections, table group headers |
| `body` | 15 / 24 | 400 | default text |
| `small` | 13 / 20 | 400 | secondary text, table cells |
| `tiny` | 11 / 16 | 500, tracking +0.04em, uppercase | labels, badges, table headers |
| `code` | 13 / 20 | 400 | mono — SHAs, paths, slugs, numbers in tables |

Rules:

- One `h1` per page. Landing gets one `display`.
- All numeric columns in tables use `code` (mono aligns digits).
- Bold is 600. Nothing uses 700+.
- Line length on the landing page: 60ch max for prose blocks.

## 5. Space, radius, elevation

- **Grid:** 4px base. Spacing tokens: `4, 8, 12, 16, 24, 32, 48, 64`.
- **Page gutter:** 24px mobile, 48px desktop. Max content width:
  1120px (landing), 1440px (apps).
- **Radius:** `6` inputs and buttons, `10` cards and modals, `full`
  badges and avatar.
- **Elevation:** one level only — `0 1px 2px rgba(28,25,23,.06), 0 4px
  16px rgba(28,25,23,.06)` on cards and popovers. No stacked shadows.
  In Ink theme, elevation is a 1px `line` border, no shadow.
- **Density:** apps default to compact tables (36px rows). The landing
  page breathes; the apps work.

## 6. Iconography and emoji

- UI icons: one open set, 16px and 20px, stroke style (Lucide or
  Heroicons-outline — pick once in BOOP-278, then never mix).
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

### 7.1 Base set

| Component | Notes |
|---|---|
| `Button` | variants: `primary` (accent), `secondary` (line border), `danger` (blocking border, confirm pattern), `ghost`. Sizes: 32 / 40. Primary is the only filled one; one per screen region. |
| `Input` / `Textarea` / `Select` | 40px tall, `line` border, `accent` focus ring, error text in `blocking` under the field. |
| `Card` | `bg-raised`, 10 radius, one elevation. Header slot + body. No nested cards. |
| `Badge` | pill, `tiny` type, tinted bg + dot. Carries all status and tier states. |
| `Table` | header in `tiny` on `bg-sunken`, 36px rows, 1px `line` row borders, numeric columns right-aligned in `code`. Sortable headers get a caret. |
| `Tabs` | underline style, 2px `accent` indicator. Used on run detail and admin tenant detail. |
| `Modal` | 480px max, scrim 40% ink. Destructive modals require typing the resource slug to confirm. |
| `Toast` | bottom-right, 4s, one line + optional undo. Never for errors that need action — those stay on screen. |
| `EmptyState` | 🐾 + one sentence + one action button. |
| `Avatar` | GitHub avatar, 20/24/32px, `full` radius. |
| `Tooltip` | `small` type, `ink` bg, 200ms delay. Definitions, not navigation. |

### 7.2 Product primitives (`packages/ui`, BOOP-278)

These are the eight shared primitives the tickets define. Visual spec:

- **`<KpiCard>`** — Card. `tiny` label, 28px mono value, delta chip
  (▲/▼ + % vs prior period, colored `optional`/`blocking`), 40px
  sparkline in `accent`. Four across on desktop, two on tablet, stack
  on mobile.
- **`<RunStatusBadge>`** — Badge. Five states per §3 mapping, dot +
  word (`Running`, never an icon alone). `running` state pulses the
  dot at 1.5s.
- **`<CostTable>`** — Table. Columns: count, tokens, prompt cost,
  completion cost, total cost. All numeric columns `code`,
  right-aligned. Footer row with column sums. Export button top-right
  (ghost, download icon).
- **`<ConfigForm>`** — stacked fields, 24px between groups. Save bar
  sticks to the bottom of the card once dirty: `Save` (primary) +
  `Discard` (ghost) + dirty dot. Field errors inline under the input,
  never toasts. Optional right-hand preview pane at 40% width.
- **`<SecretInput>`** — write-only password field. Once set, the field
  is replaced by: masked fingerprint (`sk-…4f2a`), `last rotated 12d
  ago`, and a `Rotate` button. The plaintext is never rendered back.
- **`<TimeRangePicker>`** — segmented presets `Today 7d 30d 90d
  Custom`. Custom opens two datetime inputs. The active preset reads
  as filled segment in `accent-soft`.
- **`<RoleGate>`** — server wrapper, no visual output. Unauthorized
  renders the `EmptyState` variant "This page needs the admin role."
- **`<FeedbackForm>`** — Card: rating (5 dots, fills in `accent`),
  category select, comment textarea, finding multi-select as removable
  chips. Submit posts; the new row appears in the list above without a
  page reload.

### 7.3 Signature components

- **`<ReviewSummary>`** — renders Boop's summary comment as it appears
  on GitHub: `## 🐾 Boop's review` header, TL;DR, findings table,
  sections. Used on the landing page (the sample), the run detail
  summary tab, and the docs. This component is the brand's hero
  artifact; it must render pixel-faithful to the GitHub markdown.
- **`<FindingRow>`** — tier dot + tier word, `path:line` in `code` as
  a link to GitHub, summary in `body`, posted/rejected badge.
- **`<Timeline>`** — the status-thread stages: 🤝 paw-shaken in →
  🥎 fetched → 👃 sniffing → 🦴 bone delivered (or ❌). Vertical,
  20px rows, done stages in `ink`, current in `accent` with the 👃
  pulsing, future in `ink-faint`.

## 8. Accessibility

- WCAG AA contrast, verified per token pair in §3.
- Every status and tier has a word or a shape next to the color.
- Focus rings: 2px `accent` outline, 2px offset, never removed.
- All interactive targets ≥ 32px.
- `prefers-reduced-motion`: kill the pulse on running badges and the
  timeline; no parallax anywhere, ever.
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
