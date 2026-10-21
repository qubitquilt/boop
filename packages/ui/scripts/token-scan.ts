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
 *   - `scripts/check-theme.ts` — the alias-table check.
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
 * The roots are derived from the app inventory, not written out a
 * second time. An app that joins `APPS` is picked up by every other
 * check and by `fontVariableNames`; a list written out here would let
 * it slip past the scan, and `missingRoots` could not report it
 * because the root would not be in the list.
 */
export const SCAN_ROOTS: readonly ScanRoot[] = [
  "packages/ui/src",
  ...APPS.map((app) => app.dir),
];

/**
 * A workspace-relative directory the scan reads.
 *
 * The union is closed on purpose: the scan walks a known set of
 * surfaces, and a path that is not one of them is a mistake the
 * compiler should refuse rather than the disk should refuse.
 */
export type ScanRoot = "packages/ui/src" | (typeof APPS)[number]["dir"];

/** A read of a custom property nobody declares. */
export type UndeclaredRead = { name: string; files: string[] };

/**
 * What the scan found, and what it did not look at.
 *
 * The two cases are separate types on purpose. A scan that did not
 * read every root has nothing to say about the names it did not see,
 * so the incomplete case carries no reads at all — a caller cannot
 * read them without first dealing with the roots that are missing.
 */
export type TokenScan =
  | {
      /** The scan read every root, so its reads are the whole truth. */
      complete: true;
      /** The `--boop-*` names the code reads, and the files that read them. */
      reads: Map<string, string[]>;
      /** The reads that name a property nobody declares. */
      undeclared: UndeclaredRead[];
    }
  | {
      /** The scan missed a root, so its reads are a partial truth. */
      complete: false;
      /** The roots the scan looked for and did not find. */
      missingRoots: ScanRoot[];
    };

/** Every file under a directory, skipping the build and install trees. */
function walk(dir: string): string[] {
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
function readTokenNames(repoRoot: string, root: ScanRoot, reads: Map<string, string[]>): void {
  const dir = join(repoRoot, root);
  for (const file of walk(dir)) {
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
  const missingRoots: ScanRoot[] = [];

  for (const root of SCAN_ROOTS) {
    if (!existsSync(join(repoRoot, root))) {
      missingRoots.push(root);
      continue;
    }
    readTokenNames(repoRoot, root, reads);
  }

  if (missingRoots.length > 0) {
    return { complete: false, missingRoots };
  }

  const declared = declaredTokenNames();
  const fonts = fontVariableNames(repoRoot);
  const undeclared: UndeclaredRead[] = [];
  for (const [name, files] of reads) {
    if (declared.has(name) || fonts.has(name)) continue;
    undeclared.push({ name, files: [...new Set(files)] });
  }

  return { complete: true, reads, undeclared };
}
