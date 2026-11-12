/**
 * Build the state harness (BOOP-495).
 *
 * Produces one self-contained HTML file per page and theme under
 * `packages/ui/harness/`: the React bundle inlined as a classic script
 * and the compiled Tailwind stylesheet inlined as a style tag. The
 * gates at `~/scripts/` load a local file directly, so the page cannot
 * fetch relative assets and cannot depend on a dev server.
 *
 *   cd packages/ui && bun scripts/build-states-harness.ts
 *
 * Output (gitignored):
 *
 *   harness/states-light.html   every interactive primitive
 *   harness/states-dark.html
 *   harness/shell-light.html    AppShell alone
 *   harness/shell-dark.html
 *
 * The stylesheet compiles `src/tokens.css` through the same Tailwind
 * PostCSS plugin the Next build uses, with the package's source
 * declared explicitly: a class used only in the harness or in
 * `src/` has to be in the output, and a silent miss here renders an
 * unstyled page with no error.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import postcss from "postcss";
import tailwindPostcss from "@tailwindcss/postcss";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const outDir = join(pkgRoot, "harness");
const entry = join(pkgRoot, "scripts/states-harness.tsx");

const PAGES = ["states", "shell"] as const;
const THEMES = ["light", "dark"] as const;

async function buildCss(): Promise<string> {
  const tokens = readFileSync(join(pkgRoot, "src/tokens.css"), "utf8");
  // Tailwind auto-detects nothing on a plain read: the @source block is
  // what makes the compile deterministic. `source(none)` turns the
  // auto-detection off, so a class that appears only in the harness
  // cannot reach the output by luck of a directory walk.
  const css = tokens.replace(
    '@import "tailwindcss";',
    ['@import "tailwindcss" source(none);', '@source "./";', '@source "../scripts";'].join("\n"),
  );
  if (css === tokens) {
    throw new Error("tokens.css no longer starts with the tailwind import");
  }
  const plugin = tailwindPostcss() as unknown as postcss.AcceptedPlugin;
  const result = await postcss([plugin]).process(css, { from: join(pkgRoot, "src/tokens.css") });
  return result.css;
}

/**
 * Bundle through the `bun` CLI rather than the `Bun` global: the
 * package's typecheck does not install Bun's types, and shelling out
 * keeps this script plain Node plus the one binary the repo already
 * requires for its generators.
 */
function buildJs(page: string, theme: string): string {
  const scratch = mkdtempSync(join(tmpdir(), "boop-harness-"));
  const outfile = join(scratch, "app.js");
  try {
    execFileSync(
      "bun", // NOSONAR: resolves from the developer's PATH by design; local harness build
      [
        "build",
        entry,
        `--outfile=${outfile}`,
        "--target=browser",
        "--format=iife",
        "--minify",
        `--define=__HARNESS_PAGE__=${JSON.stringify(page)}`,
        `--define=__HARNESS_THEME__=${JSON.stringify(theme)}`,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const js = readFileSync(outfile, "utf8");
    // An inline script that contained "</script>" would close the tag
    // early and truncate the bundle. Escape the closing sequence.
    return js.replace(/<\/script/gi, "<\\/script");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function page(title: string, theme: string, css: string, js: string): string {
  return [
    "<!doctype html>",
    `<html lang="en" class="${theme === "dark" ? "dark" : ""}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<style>${css}</style>`,
    "</head>",
    '<body class="bg-background text-foreground">',
    '<div id="root"></div>',
    `<script>${js}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const css = await buildCss();

for (const pageName of PAGES) {
  for (const theme of THEMES) {
    const js = buildJs(pageName, theme);
    const name = `${pageName}-${theme}.html`;
    const title = `BOOP-495 state harness: ${pageName}, ${theme}`;
    writeFileSync(join(outDir, name), page(title, theme, css, js));
    console.log(`wrote harness/${name}`);
  }
}
