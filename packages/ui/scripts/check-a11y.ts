/**
 * The accessibility gate (BOOP-544).
 *
 * The repo owns four measurement scripts. Before this ticket no job
 * ran any of them, and the one that did run — the e2e negative
 * control — pointed the state checker at a fixture built to fail. A
 * gate that only ever sees a fixture cannot fail on a product
 * regression, so it costs build time and buys nothing.
 *
 * This script is the gate. It builds the state harness, runs the
 * checkers over the product's own primitives, and exits with the
 * checker's own code:
 *
 *   0  every check passed
 *   1  a check measured a failure
 *   2  a usage error
 *   3  a check could not measure a case (a blind spot)
 *
 * The harness holds the product's real primitives, so a focus ring
 * painted at 50% alpha in one console fails here the same way it
 * failed in the 2026-11-16 review.
 *
 * Usage:
 *   cd packages/ui
 *   bun scripts/check-a11y.ts
 *   bun scripts/check-a11y.ts scripts/contrast-negative-control.html
 *
 * The second form is the negative control. It must exit nonzero: a
 * fixture built to fail that passes means the checkers stopped
 * detecting failures, and the gate above it means nothing.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The pages the harness build produces. */
const HARNESS_PAGES = [
  "harness/states-light.html",
  "harness/states-dark.html",
  "harness/shell-light.html",
  "harness/shell-dark.html",
];

/**
 * The pages that hold the primitives the avatar and text gates need.
 * The shell pages hold a nav and a user row, and no avatars.
 */
const HARNESS_STATE_PAGES = ["harness/states-light.html", "harness/states-dark.html"];

const targets = process.argv.slice(2);
if (targets.some((target) => !existsSync(resolve(pkgRoot, target)))) {
  console.error(`usage: bun scripts/check-a11y.ts [<page.html> ...]`);
  process.exit(2);
}

/**
 * Run one gate and stop at the first nonzero exit. The child's own
 * code is the gate's code, so a CI consumer can tell a failure from a
 * blind spot without reading the log.
 */
function run(label: string, command: string, args: string[]): void {
  console.log(`\n=== ${label} ===`);
  const result = spawnSync(command, args, { cwd: pkgRoot, stdio: "inherit" });
  if (result.error) {
    console.error(`${label}: ${result.error.message}`);
    process.exit(2);
  }
  if (result.status !== 0) {
    console.error(`${label}: exited ${result.status}`);
    process.exit(result.status ?? 1);
  }
}

if (targets.length === 0) {
  // The harness is generated, so it is built here rather than
  // committed. A stale harness would measure an old build.
  run("build the state harness", "bun", ["scripts/build-states-harness.ts"]);
}

const pages = targets.length > 0 ? targets : HARNESS_PAGES;
const statePages = targets.length > 0 ? targets : HARNESS_STATE_PAGES;

run("focus indicator contrast", "bun", ["scripts/check-focus-contrast.ts", ...pages]);
run("rendered text contrast and axe", "bun", ["scripts/check-state-contrast.ts", ...statePages]);
run("avatar initials contrast", "bun", ["scripts/check-avatar-contrast.ts", ...statePages]);
if (targets.length === 0) {
  // The keyboard gate drives the harness's own controls, so it only
  // runs against the harness.
  run("keyboard parity", "bun", ["scripts/check-harness-interactions.mjs"]);
}

console.log("\nRESULT: every a11y check passed");
