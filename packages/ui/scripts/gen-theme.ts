/**
 * The theme generator.
 *
 * Reads `src/tokens.source.ts` — the only place a colour is written by
 * hand — and writes the generated files.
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
  buildTokensCss,
  PALETTE_TS_PATH,
  TOKENS_CSS_PATH,
} from "./theme-build.ts";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function write(relativePath: string, contents: string): void {
  const target = join(pkgRoot, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, "utf8");
  console.log(`wrote ${relativePath}`);
}

write(TOKENS_CSS_PATH, buildTokensCss());
write(PALETTE_TS_PATH, buildPaletteTs());
