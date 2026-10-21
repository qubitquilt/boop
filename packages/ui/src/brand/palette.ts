/*
 * GENERATED FILE — do not edit.
 *
 * Source:  packages/ui/src/tokens.source.ts
 * Generate: cd packages/ui && bun scripts/gen-theme.ts
 * Check:    cd packages/ui && bun scripts/check-theme.ts
 *
 * The contract is docs/design/styleguide.md revision 4.
 */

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
  {
    name: "Boop Violet",
    role: "The identity — mascot, swatch, focus ring",
    light: "#8B5CF6",
    dark: "#8B5CF6",
  },
  {
    name: "Boop Violet Deep",
    role: "The primary button fill",
    light: "#7C3AED",
    dark: "#7C3AED",
  },
  {
    name: "Boop Violet Ink",
    role: "Brand-coloured text",
    light: "#6D28D9",
    dark: "#A78BFA",
  },
  {
    name: "PR Pass Mint",
    role: "Merged, passed, healthy",
    light: "#10B981",
    dark: "#10B981",
  },
  {
    name: "Mint Ink",
    role: "Text on a success surface",
    light: "#047857",
    dark: "#34D399",
  },
  {
    name: "Alabaster Light",
    role: "The light theme canvas",
    light: "#F8F7FC",
    dark: "#0B0914",
  },
  {
    name: "Deep Violet Ink",
    role: "Light theme text",
    light: "#18112B",
    dark: "#F3F0FF",
  },
  {
    name: "Obsidian Void",
    role: "The dark theme canvas",
    light: "#FFFFFF",
    dark: "#130F24",
  },
  {
    name: "Blocking Red",
    role: "Failed runs, destructive actions",
    light: "#DC2626",
    dark: "#F87171",
  },
  {
    name: "Follow-up Amber",
    role: "The follow-up finding tier",
    light: "#876617",
    dark: "#D6B45F",
  },
];
