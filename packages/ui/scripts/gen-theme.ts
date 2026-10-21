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
  PKG_PALETTE_TS_PATH,
  PKG_TOKENS_CSS_PATH,
  REPO_REGISTRY_ITEM_PATH,
} from "./theme-build.ts";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(pkgRoot, "../..");

/**
 * Write a generated file under a base directory.
 *
 * The base is an argument because the generated files live under two
 * of them: the package root and the repo root. The path constant says
 * which one it is — `PKG_` or `REPO_`.
 */
function write(baseDir: string, relativePath: string, contents: string): void {
  const target = join(baseDir, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, "utf8");
  console.log(`wrote ${relativePath}`);
}

write(pkgRoot, PKG_TOKENS_CSS_PATH, buildTokensCss());
write(pkgRoot, PKG_PALETTE_TS_PATH, buildPaletteTs());
write(repoRoot, REPO_REGISTRY_ITEM_PATH, buildRegistryItem());
