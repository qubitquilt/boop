/**
 * The theme generator.
 *
 * Reads `src/tokens.source.ts` — the only place a colour is written by
 * hand — and writes the generated files:
 *
 *   - `src/tokens.css`        the CSS custom properties and the
 *                             Tailwind `@theme` mapping
 *   - `src/brand/palette.ts`  the swatch list the brand kit renders
 *   - the registry item       the shadcn theme the marketing site
 *                             publishes at `booppr.com/r/boop-theme.json`
 *
 * Run it with `bun scripts/gen-theme.ts`. `scripts/check-theme.ts`
 * compares the output against what is committed, which is the drift
 * check CI runs — the same shape as `make -C apps/receiver api-drift`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildPaletteTs,
  buildRegistryItem,
  buildTokensCss,
  PALETTE_TS_PATH,
  TOKENS_CSS_PATH,
} from "./theme-build.ts";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(pkgRoot, "../..");

/**
 * The registry item is published by the marketing site, so it is
 * written there — but it is generated here, because the token source
 * is what owns it. A copy step would be a second thing to keep in
 * sync, and the drift check covers the one file.
 */
export const REGISTRY_ITEM_PATH = "apps/web-site/public/r/boop-theme.json";

function write(root: string, relativePath: string, contents: string): void {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, "utf8");
  console.log(`wrote ${relativePath}`);
}

write(pkgRoot, TOKENS_CSS_PATH, buildTokensCss());
write(pkgRoot, PALETTE_TS_PATH, buildPaletteTs());
write(repoRoot, REGISTRY_ITEM_PATH, buildRegistryItem());
