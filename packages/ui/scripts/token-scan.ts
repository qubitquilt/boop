/**
 * The token read scan.
 *
 * The apps and the shared package read `--boop-*` custom properties by
 * name, in inline styles and in stylesheets. A read of a name nobody
 * declares is invisible: the browser resolves the property to the
 * guaranteed-invalid value, the declaration that used it is dropped at
 * computed-value time, and the element quietly loses its colour. No
 * build error, no console error, no screenshot in CI.
 *
 * The scan is the shared half of two guards:
 *
 *   - `scripts/check-theme.ts` — the legacy alias count.
 *   - `src/tokens.test.ts` — the declared-read contract.
 *
 * It is a build-time module. Nothing in the app imports it.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { aliases, tokens } from "../src/tokens.source.ts";

/** The three web apps, and the directory each one lives in. */
export const APPS = [
  { name: "web-admin", dir: "apps/web-admin" },
  { name: "web-tenant", dir: "apps/web-tenant" },
  { name: "web-site", dir: "apps/web-site" },
] as const;

/** The roots the scan reads: the three apps and the shared package. */
const SCAN_ROOTS = ["apps", "packages/ui/src"] as const;

/** Every file under a directory, skipping the build and install trees. */
export function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next" || entry.name === ".git") {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

/**
 * The `--boop-*` names the code reads, and the files that read them.
 *
 * The names are distinct; the files are every place a name appears,
 * so a failure can point at the call site that has to change.
 */
export function scanTokenReads(repoRoot: string): Map<string, string[]> {
  const reads = new Map<string, string[]>();
  for (const root of SCAN_ROOTS) {
    const base = join(repoRoot, root);
    if (!existsSync(base)) continue;
    for (const file of walk(base)) {
      if (!/\.(tsx|ts|css)$/.test(file)) continue;
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/var\((--boop-[a-z0-9-]+)/g)) {
        const files = reads.get(match[1]);
        const path = relative(repoRoot, file);
        if (files) files.push(path);
        else reads.set(match[1], [path]);
      }
    }
  }
  return reads;
}

/** The `--boop-*` names the token source declares. */
export function declaredTokenNames(): Set<string> {
  const names = new Set<string>(Object.keys(aliases));
  for (const name of Object.keys(tokens)) {
    if (name.startsWith("--boop-")) names.add(name);
  }
  return names;
}

/**
 * The names next/font owns.
 *
 * next/font writes the loaded family into a CSS variable on `<html>`,
 * and the app reads that variable back in the font stack. The variable
 * is declared by the font loader at runtime, not by the token source,
 * so the root layout is where the scan learns the name from.
 */
export function fontVariableNames(repoRoot: string): Set<string> {
  const names = new Set<string>();
  for (const app of APPS) {
    const layout = join(repoRoot, app.dir, "src/app/layout.tsx");
    if (!existsSync(layout)) continue;
    const source = readFileSync(layout, "utf8");
    for (const match of source.matchAll(/variable:\s*"(--[a-z0-9-]+)"/g)) {
      names.add(match[1]);
    }
  }
  return names;
}

/**
 * The reads that name a property nobody declares.
 *
 * A read of an undeclared name resolves to the guaranteed-invalid
 * value, so the declaration that used it is dropped and the element
 * renders with no colour at all.
 */
export function undeclaredTokenReads(repoRoot: string): { name: string; files: string[] }[] {
  const declared = declaredTokenNames();
  const fonts = fontVariableNames(repoRoot);
  const undeclared: { name: string; files: string[] }[] = [];
  for (const [name, files] of scanTokenReads(repoRoot)) {
    if (declared.has(name) || fonts.has(name)) continue;
    undeclared.push({ name, files: [...new Set(files)] });
  }
  return undeclared;
}
