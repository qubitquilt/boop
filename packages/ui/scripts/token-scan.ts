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

/**
 * The roots the scan reads: the shared package and the three apps.
 *
 * The roots are named one by one, not as a loose `apps` directory, so
 * the scan can say which surface it did not read. A guard over a
 * partial tree reports success for the wrong reason, and the report
 * of what was missing is what tells the two apart.
 */
export const SCAN_ROOTS = [
  "packages/ui/src",
  "apps/web-admin",
  "apps/web-tenant",
  "apps/web-site",
] as const;

/** What the scan found, and what it did not look at. */
export type TokenScan = {
  /** The `--boop-*` names the code reads, and the files that read them. */
  reads: Map<string, string[]>;
  /** The roots the scan looked for and did not find. */
  missingRoots: string[];
  /** The reads that name a property nobody declares. */
  undeclared: { name: string; files: string[] }[];
};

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
function readTokenNames(repoRoot: string, root: string, reads: Map<string, string[]>): void {
  for (const file of walk(root)) {
    if (!/\.(tsx|ts|css)$/.test(file)) continue;
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/var\((--boop-[a-z0-9-]+)/g)) {
      const path = relative(repoRoot, file);
      const files = reads.get(match[1]);
      if (files) files.push(path);
      else reads.set(match[1], [path]);
    }
  }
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
 * Scan every root and report what the code reads.
 *
 * The roots that are missing come back in the result. A caller that
 * guards on this scan has to look at them: a scan that read nothing
 * reports no undeclared names, and "no undeclared names" means nothing
 * when the scan never looked.
 */
export function scanTokens(repoRoot: string): TokenScan {
  const reads = new Map<string, string[]>();
  const missingRoots: string[] = [];

  for (const root of SCAN_ROOTS) {
    const base = join(repoRoot, root);
    if (!existsSync(base)) {
      missingRoots.push(root);
      continue;
    }
    readTokenNames(repoRoot, base, reads);
  }

  const declared = declaredTokenNames();
  const fonts = fontVariableNames(repoRoot);
  const undeclared: { name: string; files: string[] }[] = [];
  for (const [name, files] of reads) {
    if (declared.has(name) || fonts.has(name)) continue;
    undeclared.push({ name, files: [...new Set(files)] });
  }

  return { reads, missingRoots, undeclared };
}
