/**
 * The design tokens. The ONLY place a colour is written by hand.
 *
 * `scripts/gen-theme.ts` reads this file and emits
 * `src/tokens.css` (the CSS custom properties), `src/brand/palette.ts`
 * (the swatch list for the brand kit), and — from BOOP-424 —
 * the shadcn registry item the marketing site publishes. A colour
 * written anywhere else is a bug, and `scripts/check-theme.ts` fails
 * the build when the generated files and this file disagree.
 *
 * The contract is `docs/design/styleguide.md` revision 4.
 *
 * Three rules the palette encodes:
 *
 *  1. **One hue, three roles.** Boop Violet `#8B5CF6` is the identity
 *     colour, but white on it measures 4.23:1 and a button label needs
 *     4.5:1. So `--primary` (the fill) is a darker step, `--brand` is
 *     the identity, and `--link` is the text role.
 *  2. **Mint is a semantic, not a surface.** `--success` carries it.
 *     `--accent` keeps its shadcn meaning — the quiet panel colour
 *     that hover and selected states paint. Repointing `--accent` at
 *     mint turns every dropdown selection and every active toggle
 *     into a mint block.
 *  3. **The form-field boundary is visible.** `--input` clears 3:1
 *     against its background (WCAG 1.4.11). The pre-rebrand
 *     border token measured 1.44:1 and did not. That name is retired.
 */

export type Theme = "light" | "dark";

/** A hex colour, `#RRGGBB`. */
export type Hex = `#${string}`;

/**
 * The colour palette. Every entry has a light and a dark value.
 *
 * The first block is the shadcn contract — those names are the ones
 * the registry components read. The second block is the Boop
 * extension: the text ramp steps and the finding tiers, which carry
 * meaning the shadcn set has no slot for.
 */
export const colors = {
  light: {
    /* ── shadcn contract ─────────────────────────────────────── */
    background: "#F8F7FC",
    foreground: "#18112B",
    card: "#FFFFFF",
    "card-foreground": "#18112B",
    popover: "#FFFFFF",
    "popover-foreground": "#18112B",
    primary: "#7C3AED",
    "primary-foreground": "#FFFFFF",
    secondary: "#F2EFFB",
    "secondary-foreground": "#5B21B6",
    muted: "#F4F1FC",
    "muted-foreground": "#5E547A",
    accent: "#EDE9FE",
    "accent-foreground": "#4C1D95",
    success: "#10B981",
    "success-foreground": "#047857",
    destructive: "#DC2626",
    "destructive-foreground": "#FFFFFF",
    border: "#E4DDF7",
    input: "#8F7AC4",
    ring: "#8B5CF6",
    link: "#6D28D9",
    brand: "#8B5CF6",

    /* ── The sidebar (shadcn's `sidebar` block) ───────────────
     * The console sidebar. It carries its own slot set so the
     * registry component can paint an active nav item in the brand
     * colour without the sidebar reading as a second card. */
    sidebar: "#FFFFFF",
    "sidebar-foreground": "#18112B",
    "sidebar-primary": "#7C3AED",
    "sidebar-primary-foreground": "#FFFFFF",
    "sidebar-accent": "#EDE9FE",
    "sidebar-accent-foreground": "#4C1D95",
    "sidebar-border": "#E4DDF7",
    "sidebar-ring": "#8B5CF6",

    /* ── Boop extension ───────────────────────────────────────── */
    "border-soft": "#EFEAF9",
    "text-soft": "#453C68",
    "text-faint": "#6B6288",
    "text-disabled": "#8A819F",
    "tier-blocking": "#B4503C",
    "tier-blocking-bg": "#FDF0ED",
    "tier-blocking-border": "#F0C4B8",
    "tier-followup": "#876617",
    "tier-followup-bg": "#FBF5E4",
    "tier-followup-border": "#E8D9A8",
    "tier-optional": "#2E7D52",
    "tier-optional-bg": "#E9F6EE",
    "tier-optional-border": "#B9E2CC",
    "tier-info": "#2C6FB5",
    "tier-info-bg": "#EBF2FC",
    "tier-info-border": "#BFD5F2",
    // BOOP-539: queued reuses the pending pair — two pre-start
    // states a few seconds apart do not earn two hues. Parked is a
    // slate, not the follow-up amber: that amber sits beside the
    // acceptance strip on the same page and reads as one signal.
    "status-pending-fg": "#5E547A",
    "status-pending-bg": "#F1EDFA",
    "status-parked-fg": "#3F6E8C",
    "status-parked-bg": "#EAF2F8",
    "status-running-fg": "#2C6FB5",
    "status-running-bg": "#EBF2FC",
    "status-succeeded-fg": "#2E7D52",
    "status-succeeded-bg": "#E9F6EE",
    "status-failed-fg": "#B4503C",
    "status-failed-bg": "#FDF0ED",
    "status-canceled-fg": "#7E5F41",
    "status-canceled-bg": "#F5EFE8",
  },
  dark: {
    /* ── shadcn contract ─────────────────────────────────────── */
    background: "#0B0914",
    foreground: "#F3F0FF",
    card: "#130F24",
    "card-foreground": "#F3F0FF",
    // A popover sits above a card, so it has to be the lighter
    // surface in the dark theme. #100D1D was below the card and read
    // as a hole.
    popover: "#1E1836",
    "popover-foreground": "#F3F0FF",
    primary: "#7C3AED",
    "primary-foreground": "#FFFFFF",
    secondary: "#1D1736",
    "secondary-foreground": "#C4B5FD",
    muted: "#18132B",
    "muted-foreground": "#9CA3AF",
    accent: "#241E3D",
    "accent-foreground": "#C4B5FD",
    success: "#10B981",
    "success-foreground": "#34D399",
    destructive: "#F87171",
    "destructive-foreground": "#0B0914",
    border: "#261E42",
    input: "#6A5CA8",
    ring: "#A78BFA",
    link: "#A78BFA",
    brand: "#8B5CF6",

    /* ── The sidebar (shadcn's `sidebar` block) ─────────────── */
    sidebar: "#130F24",
    "sidebar-foreground": "#F3F0FF",
    "sidebar-primary": "#7C3AED",
    "sidebar-primary-foreground": "#FFFFFF",
    "sidebar-accent": "#241E3D",
    "sidebar-accent-foreground": "#C4B5FD",
    "sidebar-border": "#261E42",
    "sidebar-ring": "#A78BFA",

    /* ── Boop extension ───────────────────────────────────────── */
    "border-soft": "#1F1A35",
    "text-soft": "#D4CEE8",
    "text-faint": "#8F89A8",
    "text-disabled": "#6A6480",
    "tier-blocking": "#D4785E",
    "tier-blocking-bg": "#3A1F1A",
    "tier-blocking-border": "#5A2E23",
    "tier-followup": "#D6B45F",
    "tier-followup-bg": "#332C17",
    "tier-followup-border": "#4E4326",
    "tier-optional": "#5FBF87",
    "tier-optional-bg": "#16301F",
    "tier-optional-border": "#235038",
    "tier-info": "#6C98E0",
    "tier-info-bg": "#17243A",
    "tier-info-border": "#23405F",
    "status-pending-fg": "#9CA3AF",
    "status-pending-bg": "#1E1933",
    "status-parked-fg": "#7FB4D4",
    "status-parked-bg": "#17293A",
    "status-running-fg": "#6C98E0",
    "status-running-bg": "#17243A",
    "status-succeeded-fg": "#5FBF87",
    "status-succeeded-bg": "#16301F",
    "status-failed-fg": "#D4785E",
    "status-failed-bg": "#3A1F1A",
    "status-canceled-fg": "#B4947B",
    "status-canceled-bg": "#2E2620",
  },
} as const satisfies Record<Theme, Record<string, Hex>>;

/**
 * The legacy `--boop-*` names, mapped onto the palette above.
 *
 * The apps read `var(--boop-*)` references. Aliasing them is what
 * let the rebrand land without a flag day. Each entry is emitted as
 * `--boop-<x>: var(--<palette key>)`, so it follows the theme
 * automatically — a custom property reference resolves at computed-value
 * time, so one declaration covers both themes.
 *
 * The table holds the legacy names **in use**, and nothing else. The
 * `theme-drift` check fails the build when a read names a name the
 * table does not declare, and when the table holds a name nothing
 * reads: a name retired on both sides at once is the migration
 * advancing.
 *
 * BOOP-425 retires these. A count of the remaining reads is in the
 * exit criterion there.
 */
export const aliases = {
  "--boop-bg": "background",
  "--boop-surface": "card",
  "--boop-surface-2": "popover",
  "--boop-surface-3": "muted",
  "--boop-border": "border",
  "--boop-border-soft": "border-soft",
  "--boop-fg": "foreground",
  "--boop-fg-strong": "foreground",
  "--boop-fg-soft": "text-soft",
  "--boop-fg-muted": "muted-foreground",
  "--boop-fg-faint": "text-faint",
  "--boop-fg-disabled": "text-disabled",
  "--boop-accent": "primary",
  "--boop-accent-strong": "primary",
  "--boop-accent-ink": "primary-foreground",
  "--boop-accent-soft": "accent",
  "--boop-accent-on-soft": "accent-foreground",
  "--boop-blocking": "tier-blocking",
  "--boop-followup": "tier-followup",
  "--boop-optional": "tier-optional",
  "--boop-accent-good": "tier-optional",
  "--boop-accent-warn": "tier-followup",
  "--boop-accent-bad": "tier-blocking",
  "--boop-status-pending-fg": "status-pending-fg",
  "--boop-status-running-fg": "status-running-fg",
  "--boop-status-succeeded-fg": "status-succeeded-fg",
  "--boop-status-failed-fg": "status-failed-fg",
} as const satisfies Record<string, keyof (typeof colors)["light"]>;

/**
 * The non-colour tokens.
 *
 * A plain string is the same in both themes. A `{ light, dark }` pair
 * differs. These are the structural tokens: the radius scale, the
 * spacing scale, the type scale, the shadows, and the layout
 * dimensions the responsive layer overrides.
 */
export const tokens = {
  /* ── Radius ───────────────────────────────────────────────── */
  /* One root, one scale. Every corner in the apps derives from it:
   * the shadcn steps (sm = root - 4, md = root - 2, lg = root,
   * xl = root + 4) and the `--boop-radius-*` names the apps read.
   *
   * The two sets use the same suffix for the same value, so a
   * component can pick either and get the same corner: `rounded-sm`
   * and `var(--boop-radius-sm)` are both 0px, `rounded-md` and
   * `var(--boop-radius-md)` are both 2px, and `rounded-lg` is the
   * root. `--boop-radius` is the root under its own name, so it and
   * `--boop-radius-lg` are the same corner.
   *
   * The root moved down from 14px because the corners were reading as
   * soft, and the soft corners were what made the padding around them
   * look accidental: a 4px corner exposes a 4px gap. No *corner* in the
   * consoles is round any more — not the pills, not the badges, not
   * the avatars. A circle that is a circle — the donut chart, the
   * language dot — is a shape, not a corner, and keeps its radius.
   * The only round things left are the marketing site's own CTA
   * buttons, which the landing spec calls for and which live in the
   * site's CSS rather than in this scale. */
  "--boop-radius-sm": "0px",
  "--boop-radius-md": "2px",
  "--boop-radius": "4px",
  "--boop-radius-lg": "4px",
  "--radius": "0.25rem",

  /* ── The card's body inset ────────────────────────────────── */
  /* How far a card's content sits from the card's border. The
   * Surface pads its body by it, a table that breaks out of that
   * padding carries it on its own rows, and the two are the same
   * number by construction — one owner, three readers. */
  "--boop-surface-inset": "16px",

  /* ── Spacing (4px base) ───────────────────────────────────── */
  "--boop-spacing-xs": "4px",
  "--boop-spacing-sm": "8px",
  "--boop-spacing-md": "12px",
  "--boop-spacing-lg": "16px",
  "--boop-spacing-xl": "24px",
  "--boop-spacing-2xl": "32px",

  /* ── Typography ───────────────────────────────────────────── */
  /* The readability floor. The first redesign shipped an 8/9/10/11px
   * scale on the theory that dense apps want tiny type; in practice
   * 11px body and 8px labels were hard to read and the apps felt
   * cramped. This scale is still dense — nothing below 11px, body at
   * 14px — but every step is legible without zooming.
   *
   * 2xs is the floor and it is labels-only: uppercase, letterspaced
   * micro-labels and table column headers where the context carries
   * the meaning. If a read needs prose, step up to xs or sm. */
  "--boop-font-size-2xs": "11px",
  "--boop-font-size-xs": "12px",
  "--boop-font-size-sm": "13px",
  "--boop-font-size": "14px",
  "--boop-font-size-md": "15px",
  "--boop-font-size-lg": "16px",
  "--boop-font-size-xl": "19px",
  "--boop-font-size-2xl": "22px",
  "--boop-font-size-3xl": "28px",

  /* Atkinson Hyperlegible Next ships a real 200–800 weight axis, so
   * the apps' 75 intermediate weights are real weights and not
   * browser-synthesized. The classic Atkinson Hyperlegible has only
   * 400 and 700. */
  "--boop-font-ui":
    "'Atkinson Hyperlegible Next', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
  "--boop-font-mono":
    "'Source Code Pro', ui-monospace, 'SF Mono', SFMono-Regular, Menlo, monospace",

  /* ── Shadows ──────────────────────────────────────────────── */
  "--boop-shadow-sm": {
    light: "0 1px 2px rgba(16, 12, 40, 0.06)",
    dark: "0 1px 2px rgba(0, 0, 0, 0.24)",
  },
  "--boop-shadow-md": {
    light: "0 4px 16px rgba(16, 12, 40, 0.08)",
    dark: "0 4px 16px rgba(0, 0, 0, 0.32)",
  },
  "--boop-shadow-lg": {
    light: "0 12px 35px rgba(16, 12, 40, 0.12)",
    dark: "0 12px 35px rgba(0, 0, 0, 0.32)",
  },
  "--boop-shadow-toast": {
    light: "0 16px 50px rgba(16, 12, 40, 0.18)",
    dark: "0 16px 50px rgba(0, 0, 0, 0.6)",
  },

  /* ── Gradients ────────────────────────────────────────────── */
  "--boop-gradient-card": {
    light: "linear-gradient(145deg, #FFFFFF, #FAF8FE)",
    dark: "linear-gradient(145deg, #18132B, #151024)",
  },
  "--boop-gradient-summary": {
    light: "linear-gradient(135deg, #F4F0FF, #FAF8FE)",
    dark: "linear-gradient(135deg, #1B1435, #18132B)",
  },
  "--boop-gradient-banner": {
    light: "linear-gradient(100deg, #F2EEFF, #FAF8FE)",
    dark: "linear-gradient(100deg, #1B1435, #17171A)",
  },
  "--boop-gradient-button": "linear-gradient(#7C3AED, #6D28D9)",
  "--boop-gradient-bar": {
    light: "linear-gradient(#8B5CF6, #5B21B6)",
    dark: "linear-gradient(#A78BFA, #514879)",
  },

  /* ── Layout dimensions ────────────────────────────────────── */
  /* These are the knobs the responsive layer drives. Keep the desktop
   * values here and let the media queries at the bottom of tokens.css
   * override them — do not hardcode a second width in a component. */
  "--boop-sidebar-width": "234px",
  "--boop-sidebar-width-icon": "60px",
  "--boop-topbar-height": "59px",
  "--boop-bottom-nav-height": "58px",
  "--boop-tabbar-height": "40px",
  "--boop-gutter": "24px",

  /* ── Motion ───────────────────────────────────────────────── */
  /* Durations and easings for transitions and busy indicators.
   * Reduced-motion still wins at the media-query level in base.css. */
  "--boop-motion-fast": "120ms",
  "--boop-motion-normal": "180ms",
  "--boop-motion-slow": "300ms",
  "--boop-ease-standard": "cubic-bezier(0.2, 0, 0, 1)",
  "--boop-ease-entrance": "cubic-bezier(0.16, 1, 0.3, 1)",
  "--boop-ease-exit": "cubic-bezier(0.4, 0, 1, 1)",

  /* ── Z-index scale ────────────────────────────────────────── */
  /* One stack for every console: sticky chrome below dropdowns,
   * dropdowns below overlays, modals above overlays, toasts on top.
   * The values follow what the tree actually paints today so migrating
   * a consumer cannot drop it beneath something it currently sits
   * above: sticky covers the topbar (z-30) and bottom nav (z-40),
   * dropdown starts at the current menu/select/tooltip layer (z-50),
   * and overlay, modal, and toast ascend from there. No component
   * reads these tokens yet — consumers must migrate off raw z-*
   * utilities before relying on the scale. */
  "--boop-z-base": "0",
  "--boop-z-sticky": "40",
  "--boop-z-dropdown": "50",
  "--boop-z-overlay": "60",
  "--boop-z-modal": "70",
  "--boop-z-toast": "80",

  /* ── Focus-ring geometry ──────────────────────────────────── */
  /* The one focus signature (styleguide §8): a 3px ring in --ring
   * at full opacity, flush by default; a clipped container switches
   * to an inset ring of the same width. */
  "--boop-focus-ring-width": "3px",
  "--boop-focus-ring-offset": "0px",
} as const satisfies Record<string, string | { light: string; dark: string }>;

/**
 * The swatches the brand kit shows, and the role each one carries.
 * The palette key is here; the hex comes from the palette, so a
 * swatch and the colour the app renders cannot disagree. The rendered
 * list — the swatch with its light and dark hex — is generated into
 * `src/brand/palette.ts`, and that is what the brand kit page imports.
 */
export const swatchRoles = [
  { key: "brand", name: "Boop Violet", role: "The identity — mascot, swatch, focus ring" },
  { key: "primary", name: "Boop Violet Deep", role: "The primary button fill" },
  { key: "link", name: "Boop Violet Ink", role: "Brand-coloured text" },
  { key: "success", name: "PR Pass Mint", role: "Merged, passed, healthy" },
  { key: "success-foreground", name: "Mint Ink", role: "Text on a success surface" },
  { key: "background", name: "Alabaster Light", role: "The light theme canvas" },
  { key: "foreground", name: "Deep Violet Ink", role: "Light theme text" },
  { key: "card", name: "Obsidian Void", role: "The dark theme canvas" },
  { key: "destructive", name: "Blocking Red", role: "Failed runs, destructive actions" },
  { key: "tier-followup", name: "Follow-up Amber", role: "The follow-up finding tier" },
] as const satisfies readonly { key: keyof (typeof colors)["light"]; name: string; role: string }[];
