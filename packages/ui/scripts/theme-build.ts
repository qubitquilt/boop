/**
 * The theme build — the pure functions.
 *
 * `gen-theme.ts` writes what these produce; `check-theme.ts` compares
 * what they produce against what is committed. Keeping them apart is
 * what lets the drift check run without writing to the tree first.
 *
 * The output is deterministic. No timestamps, no ordering by object
 * iteration accidents — the source's own key order is the output's key
 * order, so a diff shows a real change and nothing else.
 */

import { hexToOklch, normalizeHex } from "../src/lib/color.ts";
import { aliases, colors, swatchRoles, tokens } from "../src/tokens.source.ts";

/**
 * The generated files, and the root each one is resolved against.
 *
 * Two of them live under the package and one lives under the repo, so
 * the base is part of the value: a caller that joins the wrong root
 * resolves a file that was never written, and the failure sends the
 * author to a path that does not exist.
 *
 * The registry item is published by the marketing site, so it is
 * written there — but it is generated here, because the token source
 * is what owns it. A copy step would be a second thing to keep in
 * sync.
 */
export const PKG_TOKENS_CSS_PATH = "src/tokens.css";
export const PKG_PALETTE_TS_PATH = "src/brand/palette.ts";
export const REPO_REGISTRY_ITEM_PATH = "apps/web-site/public/r/boop-theme.json";

const BANNER = `/*
 * GENERATED FILE — do not edit.
 *
 * Source:  packages/ui/src/tokens.source.ts
 * Generate: cd packages/ui && bun scripts/gen-theme.ts
 * Check:    cd packages/ui && bun scripts/check-theme.ts
 *
 * The contract is docs/design/styleguide.md revision 4.
 */`;

/**
 * The Tailwind colour namespace entries the shadcn set maps to.
 *
 * Every one of these becomes a utility: `--color-primary` gives
 * `bg-primary` and `text-primary`, `--color-muted-foreground` gives
 * `text-muted-foreground`. The list is explicit so a new palette entry
 * does not silently miss its utility.
 */
export const THEME_COLORS = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "success",
  "success-foreground",
  "destructive",
  "destructive-foreground",
  "border",
  "input",
  "ring",
  "link",
  "brand",
  "sidebar",
  "sidebar-foreground",
  "sidebar-primary",
  "sidebar-primary-foreground",
  "sidebar-accent",
  "sidebar-accent-foreground",
  "sidebar-border",
  "sidebar-ring",
  "border-soft",
  "text-soft",
  "text-faint",
  "text-disabled",
  "tier-blocking",
  "tier-blocking-bg",
  "tier-blocking-border",
  "tier-followup",
  "tier-followup-bg",
  "tier-followup-border",
  "tier-optional",
  "tier-optional-bg",
  "tier-optional-border",
  "tier-info",
  "tier-info-bg",
  "tier-info-border",
  "status-pending-fg",
  "status-pending-bg",
  "status-running-fg",
  "status-running-bg",
  "status-succeeded-fg",
  "status-succeeded-bg",
  "status-failed-fg",
  "status-failed-bg",
  "status-canceled-fg",
  "status-canceled-bg",
] as const;

function colorBlock(theme: "light" | "dark"): string {
  const lines: string[] = [];
  for (const [key, hex] of Object.entries(colors[theme])) {
    lines.push(`  --${key}: ${hexToOklch(hex)};`);
  }
  return lines.join("\n");
}

function staticTokenBlock(): string {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(tokens)) {
    if (typeof value === "string") lines.push(`  ${name}: ${value};`);
  }
  return lines.join("\n");
}

function themedTokenBlock(theme: "light" | "dark"): string {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(tokens)) {
    if (typeof value !== "string") lines.push(`  ${name}: ${value[theme]};`);
  }
  return lines.join("\n");
}

function aliasBlock(): string {
  const lines: string[] = [];
  for (const [name, key] of Object.entries(aliases)) {
    // A self-referential alias (`--boop-x: var(--boop-x)`) is a
    // cycle: the browser resolves it to the guaranteed-invalid value
    // and every read of it falls back to unset. Catch it here rather
    // than in a screenshot.
    if (name.slice(2) === key) {
      throw new Error(
        `alias ${name} points at itself; the palette key must differ from the alias name`,
      );
    }
    lines.push(`  ${name}: var(--${key});`);
  }
  return lines.join("\n");
}

function themeBlock(): string {
  const lines: string[] = [];
  for (const key of THEME_COLORS) {
    lines.push(`  --color-${key}: var(--${key});`);
  }
  return lines.join("\n");
}

export function buildTokensCss(): string {
  return `${BANNER}

@import "tailwindcss";

@custom-variant dark (&:where(.dark, .dark *));

/*
 * The light theme. The .dark block below overrides the same names, so
 * every alias and every structural token follows the theme without
 * being declared twice.
 */
:root {
${colorBlock("light")}

  /* ── The legacy --boop-* names ──────────────────────────────
   * One declaration covers both themes: a custom property reference
   * resolves at computed-value time, so --boop-bg picks up the .dark
   * value of --background without a second rule. BOOP-425 retires
   * this block once the call sites have migrated. */
${aliasBlock()}

  /* ── Structural tokens ───────────────────────────────────── */
${staticTokenBlock()}

  /* ── The structural tokens that differ per theme ─────────────
   * A shadow and a gradient are not one value in both themes: the
   * light canvas throws a soft shadow and the dark canvas throws a
   * deep one. The light half belongs here, in :root — a themed token
   * that is only declared in .dark is undefined in the light theme,
   * and every read of it falls back to nothing. */
${themedTokenBlock("light")}
}

/*
 * The dark theme. The structural tokens that differ per theme are
 * declared here; the rest are inherited from :root.
 */
.dark {
${colorBlock("dark")}

${themedTokenBlock("dark")}
}

/*
 * The Tailwind mapping. The "inline" option makes the utilities emit
 * the var() reference rather than a build-time value, so a .dark
 * override actually reaches the class.
 */
@theme inline {
${themeBlock()}

  --font-sans: var(--boop-font-ui);
  --font-mono: var(--boop-font-mono);

  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);

  --shadow-sm: var(--boop-shadow-sm);
  --shadow-md: var(--boop-shadow-md);
  --shadow-lg: var(--boop-shadow-lg);
}

/* "running" indicator pulse (RunStatusBadge, provisioning badges) */
@keyframes boop-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.3;
  }
}

/*
 * The <Input> primitive's focus ring. It lives here rather than in an
 * injected onFocus handler so the component stays free of event
 * handlers and can render inside a Server Component.
 */
.boop-input:focus {
  border-color: var(--ring);
}
.boop-input::placeholder {
  color: var(--boop-fg-faint);
}

/* ═══════ Responsive layer ═══════════════════════════════════
 *
 * The whole UI is inline styles, so the breakpoints live here as
 * CSS custom-property overrides plus a handful of rules for the
 * structural cases media queries cannot reach through a var
 * (sidebar label visibility, wide-table scroll, touch targets).
 *
 * Components must read these tokens — never hardcode a width, a
 * gutter, or a media query of their own. If a new component needs
 * to react to a breakpoint, add a token here first.
 */

/* Tablet: the 234px sidebar plus content stops fitting comfortably
 * against a data table. Collapse to an icon rail. */
@media (max-width: 900px) {
  :root {
    --boop-sidebar-width: 60px;
    --boop-gutter: 20px;
  }
}

/* Phone: no room for a rail either. The rail stays (it is the only
 * nav) but the content gutter tightens and the topbar drops so a
 * data table gets the vertical room instead. */
@media (max-width: 640px) {
  :root {
    --boop-gutter: 14px;
    --boop-topbar-height: 54px;
  }
}

/* Structural rules the tokens cannot express. */

@media (max-width: 900px) {
  /* Rail mode: hide every text label in the sidebar. Elements are
   * marked data-boop-rail-hide by AppShell. */
  [data-boop-shell] [data-boop-rail-hide] {
    display: none !important;
  }
  /* Centre the remaining icons. */
  [data-boop-shell] [data-boop-rail] {
    justify-content: center !important;
    padding-left: 0 !important;
    padding-right: 0 !important;
  }
}

/* Every table in the apps is dense by design. Below tablet, let the
 * table scroll inside its own container instead of pushing the page
 * sideways — a horizontally scrolling page loses the sidebar and the
 * topbar with it.
 *
 * min-width: max-content is scoped to real <table> elements on
 * purpose. Applying it to every child would stop prose and form
 * fields from ever wrapping.
 *
 * The selector is a descendant, not a child: the shadcn Table wraps
 * the <table> in its own scroll container, so a direct-child selector
 * never matched it and the dense tables squished on a phone instead
 * of scrolling. */
@media (max-width: 900px) {
  [data-boop-scroll-x] {
    overflow-x: auto !important;
    -webkit-overflow-scrolling: touch;
  }
  [data-boop-scroll-x] table {
    min-width: max-content;
  }
}

/* Touch targets. Pointer:coarse keeps this off desktop mice, where
 * a 28px target is correct for a dense admin tool. */
@media (pointer: coarse) {
  [data-boop-touch] {
    min-height: 40px !important;
    min-width: 40px !important;
  }
  [data-boop-scroll-x] {
    /* Room for a scrollbar-less flick gesture without a sticky
     * hover state catching the wrong row. */
    scroll-snap-type: x proximity;
  }
}

/* Long unbroken strings — repo paths, SHAs, URLs — are the main
 * cause of overflow in a narrow column. Break them rather than let
 * them set a min-content floor. */
@media (max-width: 900px) {
  [data-boop-break] {
    overflow-wrap: anywhere;
    word-break: break-word;
    min-width: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
`;
}

/**
 * The copyable theme snippet.
 *
 * The brand kit shows this and the registry item (BOOP-424) publishes
 * it, so both are generated from the same source as the CSS. A
 * copy-pasted snippet that has drifted from the running app is worse
 * than no snippet.
 */
export function buildThemeSnippet(): string {
  return `:root {
${colorBlock("light")}
}

.dark {
${colorBlock("dark")}
}`;
}

/**
 * The shadcn registry item.
 *
 * `npx shadcn@latest add https://booppr.com/r/boop-theme.json` installs
 * BoopPr's design system into another project. The published values are
 * complete colour functions, because a registry consumer's `globals.css`
 * has to stand on its own — the bare HSL channels the in-app convention
 * uses (`hsl(var(--primary))`) would not.
 *
 * The same source produces the CSS, so a consumer installs the theme
 * the app actually runs.
 */
export function buildRegistryItem(): string {
  const vars = (theme: "light" | "dark") =>
    Object.fromEntries(
      Object.entries(colors[theme]).map(([key, hex]) => [key, hexToOklch(hex)]),
    );

  return `${JSON.stringify(
    {
      $schema: "https://ui.shadcn.com/schema/registry-item.json",
      name: "boop-theme",
      type: "registry:theme",
      title: "BoopPr theme",
      description:
        "The BoopPr design system: Boop Violet and PR Pass Mint, in the Alabaster Light and Obsidian Dark themes.",
      cssVars: {
        theme: {
          "font-sans": "'Atkinson Hyperlegible Next', sans-serif",
          "font-mono": "'Source Code Pro', monospace",
          radius: tokens["--radius"],
        },
        light: vars("light"),
        dark: vars("dark"),
      },
    },
    null,
    2,
  )}\n`;
}

export function buildPaletteTs(): string {
  const entries = swatchRoles.map((s) => {
    const light = normalizeHex(colors.light[s.key]);
    const dark = normalizeHex(colors.dark[s.key]);
    return `  {
    name: ${JSON.stringify(s.name)},
    role: ${JSON.stringify(s.role)},
    light: ${JSON.stringify(light)},
    dark: ${JSON.stringify(dark)},
  },`;
  });

  return `${BANNER}

/**
 * The swatch list the brand kit renders. The hex values come from the
 * palette, so a swatch and the colour the app renders cannot disagree.
 */
export type Swatch = {
  name: string;
  role: string;
  light: string;
  dark: string;
};

export const swatches: readonly Swatch[] = [
${entries.join("\n")}
];
`;
}
