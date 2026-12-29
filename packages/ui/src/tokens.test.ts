import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { contrastRatio } from "./lib/color.ts";
import { aliases, colors, tokens } from "./tokens.source.ts";
import { buildTokensCss, THEME_COLORS } from "../scripts/theme-build.ts";
import { APPS } from "../scripts/inventory.ts";
import { scanTokens } from "../scripts/token-scan.ts";
import type { ScanRoot } from "../scripts/token-scan.ts";

/** The repo root, from this file. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** The scan over the whole workspace. One walk, two assertions. */
const scan = scanTokens(repoRoot);

/**
 * The contrast contract.
 *
 * The palette is generated, so a colour change is a one-line edit in
 * `tokens.source.ts` — and a one-line edit can quietly break a badge.
 * These assertions are the reason the palette is safe to edit: a
 * change that pushes a pair under its WCAG target fails the suite
 * instead of shipping.
 *
 * The targets:
 *
 *  - **4.5:1** for text (WCAG 1.4.3). The app's body text is 14px and
 *    its labels are 11px, so nothing here is "large text".
 *  - **3:1** for a UI boundary (WCAG 1.4.11). The form-field border
 *    and the focus ring qualify; a card border does not, because the
 *    card is also distinguished by its background.
 *
 * The rules that caught real failures:
 *
 *  - Mint is a fill, not a text colour. `#10B981` on white measured
 *    2.54:1. `--success-foreground` is a different, darker value in
 *    light and a lighter one in dark.
 *  - One hue, three roles. White on the brand violet `#8B5CF6`
 *    measured 4.23:1, so the button fill is a darker step and the
 *    brand colour keeps the identity role.
 *  - The input border has to be visible. The pre-rebrand border
 *    token measured 1.44:1.
 */

type Surface = "page" | "card" | "muted";

const SURFACES: Record<"light" | "dark", Record<Surface, string>> = {
  light: {
    page: colors.light.background,
    card: colors.light.card,
    muted: colors.light.muted,
  },
  dark: {
    page: colors.dark.background,
    card: colors.dark.card,
    muted: colors.dark.muted,
  },
};

/**
 * The text tokens and the surfaces they are read on. A text token is
 * listed against every surface it can land on — a muted label on a
 * muted row is the worst case.
 *
 * A token that only ever appears on its own fill (`primary-foreground`
 * on a primary button) is not here. It is in FILL_PAIRS, and testing
 * it against the page background is testing the wrong thing: white
 * on the dark page is not a contrast failure, it is a colour nobody
 * renders.
 */
const TEXT_TOKENS: readonly (keyof (typeof colors)["light"])[] = [
  "foreground",
  "muted-foreground",
  "text-soft",
  "text-faint",
  "link",
  "tier-blocking",
  "tier-followup",
  "tier-optional",
  "tier-info",
  "status-pending-fg",
  "status-parked-fg",
  "status-running-fg",
  "status-succeeded-fg",
  "status-failed-fg",
  "status-canceled-fg",
];

/** A foreground on its own fill. */
const FILL_PAIRS: readonly {
  fg: keyof (typeof colors)["light"];
  bg: keyof (typeof colors)["light"];
}[] = [
  { fg: "primary-foreground", bg: "primary" },
  { fg: "secondary-foreground", bg: "secondary" },
  { fg: "accent-foreground", bg: "accent" },
  { fg: "destructive-foreground", bg: "destructive" },
  { fg: "muted-foreground", bg: "muted" },
  { fg: "card-foreground", bg: "card" },
];

/**
 * The sidebar (shadcn's `sidebar-*` block) foreground-on-fill pairs, its
 * ring boundary, and the complete key set.
 *
 * `--sidebar-border` is not asserted as a perceivable boundary: like the
 * card border, the sidebar is already distinguished by its own fill.
 */
const SIDEBAR_KEYS = [
  "sidebar",
  "sidebar-foreground",
  "sidebar-primary",
  "sidebar-primary-foreground",
  "sidebar-accent",
  "sidebar-accent-foreground",
  "sidebar-border",
  "sidebar-ring",
] as const satisfies readonly (keyof (typeof colors)["light"])[];

const SIDEBAR_FILL_PAIRS: readonly {
  fg: keyof (typeof colors)["light"];
  bg: keyof (typeof colors)["light"];
}[] = [
  { fg: "sidebar-foreground", bg: "sidebar" },
  { fg: "sidebar-primary-foreground", bg: "sidebar-primary" },
  { fg: "sidebar-accent-foreground", bg: "sidebar-accent" },
];

/** A UI boundary that has to be perceivable on its own. */
const BOUNDARY_TOKENS: readonly (keyof (typeof colors)["light"])[] = ["input", "ring"];

/** The tier text on its own tint — the badge. */
const BADGE_PAIRS: readonly {
  fg: keyof (typeof colors)["light"];
  bg: keyof (typeof colors)["light"];
}[] = [
  { fg: "tier-blocking", bg: "tier-blocking-bg" },
  { fg: "tier-followup", bg: "tier-followup-bg" },
  { fg: "tier-optional", bg: "tier-optional-bg" },
  { fg: "tier-info", bg: "tier-info-bg" },
  { fg: "status-pending-fg", bg: "status-pending-bg" },
  { fg: "status-parked-fg", bg: "status-parked-bg" },
  { fg: "status-running-fg", bg: "status-running-bg" },
  { fg: "status-succeeded-fg", bg: "status-succeeded-bg" },
  { fg: "status-failed-fg", bg: "status-failed-bg" },
  { fg: "status-canceled-fg", bg: "status-canceled-bg" },
];

function ratio(a: string, b: string): number {
  return contrastRatio(a, b);
}

describe("the palette", () => {
  for (const theme of ["light", "dark"] as const) {
    const palette = colors[theme];

    describe(`in the ${theme} theme`, () => {
      test("the text tokens clear 4.5:1 on every surface", () => {
        for (const key of TEXT_TOKENS) {
          for (const [surface, color] of Object.entries(SURFACES[theme])) {
            const r = ratio(palette[key], color);
            expect({
              token: key,
              surface,
              ratio: Number(r.toFixed(2)),
              ok: r >= 4.5,
            }).toEqual({ token: key, surface, ratio: Number(r.toFixed(2)), ok: true });
          }
        }
      });

      test("a foreground clears 4.5:1 on its own fill", () => {
        for (const { fg, bg } of FILL_PAIRS) {
          const r = ratio(palette[fg], palette[bg]);
          expect({
            pair: `${fg} on ${bg}`,
            ratio: Number(r.toFixed(2)),
            ok: r >= 4.5,
          }).toEqual({ pair: `${fg} on ${bg}`, ratio: Number(r.toFixed(2)), ok: true });
        }
      });

      test("the success foreground clears 4.5:1 on every surface", () => {
        // Mint is a semantic fill, not a text surface (styleguide §3.3):
        // `--success-foreground` is the readable text on a surface that
        // carries mint semantics, and it is the one foreground whose value
        // changes per theme. It cannot go in FILL_PAIRS as a foreground on
        // the mint fill itself — that pair measures 2.16:1 in light and
        // 1.32:1 in dark.
        for (const [surface, color] of Object.entries(SURFACES[theme])) {
          const r = ratio(palette["success-foreground"], color);
          expect({
            token: "success-foreground",
            surface,
            ratio: Number(r.toFixed(2)),
            ok: r >= 4.5,
          }).toEqual({
            token: "success-foreground",
            surface,
            ratio: Number(r.toFixed(2)),
            ok: true,
          });
        }
      });

      test("the sidebar block clears its WCAG targets", () => {
        for (const key of SIDEBAR_KEYS) {
          expect({ key, declared: key in palette }).toEqual({ key, declared: true });
        }
        for (const { fg, bg } of SIDEBAR_FILL_PAIRS) {
          const r = ratio(palette[fg], palette[bg]);
          expect({
            pair: `${fg} on ${bg}`,
            ratio: Number(r.toFixed(2)),
            ok: r >= 4.5,
          }).toEqual({ pair: `${fg} on ${bg}`, ratio: Number(r.toFixed(2)), ok: true });
        }
        for (const surface of ["page", "card", "sidebar"] as const) {
          const bg = surface === "sidebar" ? palette.sidebar : SURFACES[theme][surface];
          const r = ratio(palette["sidebar-ring"], bg);
          expect({
            token: "sidebar-ring",
            surface,
            ratio: Number(r.toFixed(2)),
            ok: r >= 3,
          }).toEqual({ token: "sidebar-ring", surface, ratio: Number(r.toFixed(2)), ok: true });
        }
      });

      test("the boundary tokens clear 3:1 on the page and the card", () => {
        for (const key of BOUNDARY_TOKENS) {
          for (const surface of ["page", "card"] as const) {
            const r = ratio(palette[key], SURFACES[theme][surface]);
            expect({
              token: key,
              surface,
              ratio: Number(r.toFixed(2)),
              ok: r >= 3,
            }).toEqual({ token: key, surface, ratio: Number(r.toFixed(2)), ok: true });
          }
        }
      });

      test("a badge clears 4.5:1 on its own tint", () => {
        for (const { fg, bg } of BADGE_PAIRS) {
          const r = ratio(palette[fg], palette[bg]);
          expect({
            pair: `${fg} on ${bg}`,
            ratio: Number(r.toFixed(2)),
            ok: r >= 4.5,
          }).toEqual({ pair: `${fg} on ${bg}`, ratio: Number(r.toFixed(2)), ok: true });
        }
      });
    });
  }
});

describe("the aliases", () => {
  test("none of them points at itself", () => {
    // A self-referential alias is a cycle: the browser resolves it to
    // the guaranteed-invalid value and every read falls back to unset.
    for (const [name, key] of Object.entries(aliases)) {
      expect(name.slice(2)).not.toBe(key);
    }
  });

  test("every one of them names a palette entry that exists", () => {
    for (const [name, key] of Object.entries(aliases)) {
      expect({ name, key, known: key in colors.light }).toEqual({
        name,
        key,
        known: true,
      });
    }
  });
});

describe("the structural tokens", () => {
  test("every one of them is a value or a light/dark pair", () => {
    for (const [name, value] of Object.entries(tokens)) {
      const ok =
        typeof value === "string" ||
        (typeof value === "object" &&
          value !== null &&
          typeof value.light === "string" &&
          typeof value.dark === "string");
      expect({ name, ok }).toEqual({ name, ok: true });
    }
  });

  test("the two themes differ only where the design says they do", () => {
    for (const [name, value] of Object.entries(tokens)) {
      if (typeof value === "string") continue;
      // A themed token that is identical in both themes is a token
      // that should be static — it is one more thing to keep in sync.
      const themed = value as { light: string; dark: string };
      expect({ name, differs: themed.light !== themed.dark }).toEqual({
        name,
        differs: true,
      });
    }
  });
});

describe("the Tailwind namespace", () => {
  test("every palette entry has a utility", () => {
    // The list in `scripts/theme-build.ts` is what turns a palette
    // key into `bg-<key>` and `text-<key>`. A palette entry the list
    // does not name has no utility, and nothing says so: the colour
    // exists, and no class can reach it.
    for (const key of Object.keys(colors.light)) {
      expect({ key, mapped: (THEME_COLORS as readonly string[]).includes(key) }).toEqual({
        key,
        mapped: true,
      });
    }
  });

  test("every mapped utility names a palette entry", () => {
    for (const key of THEME_COLORS) {
      expect({ key, known: key in colors.light }).toEqual({ key, known: true });
    }
  });
});

describe("the token reads", () => {
  test("every one of them names a declared property", () => {
    // A read of a name nobody declares resolves to the guaranteed-
    // invalid value: the browser drops the declaration, the element
    // loses its colour, and no build error says why. The token source
    // declares the aliases and the structural tokens; next/font
    // declares the two font variables the root layouts hand it.
    if (!scan.complete) {
      throw new Error(`the scan did not read: ${scan.missingRoots.join(", ")}`);
    }
    expect(scan.undeclared).toEqual([]);
  });

  test("the scan read every root", () => {
    // A scan that read nothing reports no undeclared name, and "no
    // undeclared name" means nothing when the scan never looked. A
    // checkout that holds only this package would pass the assertion
    // above for the wrong reason.
    expect(scan.complete).toBe(true);
  });

  test("the scan names the roots it did not find", () => {
    // The assertion above cannot fail in a full checkout, so the
    // branch it protects is never taken. A throwaway root that holds
    // nothing is what a package-only checkout looks like to the scan.
    const empty = mkdtempSync(join(tmpdir(), "boop-token-scan-"));
    try {
      const partial = scanTokens(empty);
      if (partial.complete) {
        throw new Error("an empty root scanned complete");
      }
      expect([...partial.missingRoots].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(
        ["packages/ui/src", ...APPS.map((app) => app.dir)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("ScanRoot remains a closed union (compile-time guard)", () => {
    // This assignment is a compile-time guard, not a runtime check.
    // packages/ui/tsconfig.json includes src/**/*.ts, so the package's
    // `tsc --noEmit` typecheck covers it. `bun test` alone does not
    // enforce this; if `dir` widens to `string`, the assignment fails.
    type ScanRootIsClosed = [ScanRoot] extends [string]
      ? [string] extends [ScanRoot]
        ? false
        : true
      : false;
    const scanRootClosedAtCompileTime: ScanRootIsClosed = true;
    expect(scanRootClosedAtCompileTime).toBe(true);
  });
});

describe("the generated stylesheet", () => {
  test("every themed token is declared in both themes", () => {
    // The drift check compares the committed CSS with what the
    // generator produces, so a generator that drops a token and a
    // regenerated file agree with each other. This assertion is what
    // catches that: the light half of a themed token has to be in the
    // `:root` block, and the dark half in the `.dark` block.
    const css = buildTokensCss();
    const darkStart = css.indexOf(".dark {");
    expect(darkStart).toBeGreaterThan(0);
    const rootCss = css.slice(0, darkStart);
    const darkCss = css.slice(darkStart);

    for (const [name, value] of Object.entries(tokens)) {
      if (typeof value === "string") continue;
      expect({
        name,
        inRoot: rootCss.includes(`${name}: ${value.light};`),
        inDark: darkCss.includes(`${name}: ${value.dark};`),
      }).toEqual({ name, inRoot: true, inDark: true });
    }
  });
});
