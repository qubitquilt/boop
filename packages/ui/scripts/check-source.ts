/**
 * The source lint — the guard beside `check-theme.ts` in theme-drift.yaml.
 *
 * The token contract keeps the palette honest, but a component can still
 * bypass it three ways: reach for a native `<select>` instead of the
 * styled primitive, print emoji or an em dash where the type scale owns
 * the punctuation, or hard-code a `px`/hex value in an inline style
 * object. None of those produce a build error, and all of them show up
 * as a rendered accessibility or visual-regression defect.
 *
 * The scan reads each app's `src` tree through the shared app inventory, so a
 * new web app is covered without a second list of roots. A line that
 * deliberately needs an exception carries an explicit allow comment:
 *
 *   // boop-allow-source-lint: native-select
 *
 * The comment suppresses that rule on that line only. Omitting the rule
 * (`// boop-allow-source-lint`) suppresses all rules on the line. The
 * reason belongs beside it so a reviewer can see why the bypass exists.
 *
 * The frozen baseline in `check-source.baseline.ts` carries the findings
 * that were already in the workspace when this gate landed (em dashes and
 * four native selects reintroduced by the #1604 redesign after BOOP-476
 * and BOOP-478). It has one entry per occurrence, reconciled as a multiset:
 * a duplicate line is grandfathered only as many times as it appears in
 * the baseline, so one more copy of an existing line fails the build.
 * The baseline can only shrink, one fixed finding at a time.
 *
 * Usage:
 *   cd packages/ui
 *   bun scripts/check-source.ts
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SOURCE_LINT_BASELINE } from "./check-source.baseline.ts";
import { APPS } from "./inventory.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");

export type SourceRule = "native-select" | "emoji" | "em-dash" | "raw-style-value";

export type Finding = {
  /** Workspace-relative path. */
  file: string;
  line: number;
  rule: SourceRule;
  text: string;
};

export type SourceScan =
  | { complete: true; findings: Finding[]; filesScanned: number }
  | { complete: false; missingRoots: string[]; untrackedApps: string[] };

export type BaselineReconciliation = {
  /** Findings beyond the baseline's count for their key, with real line numbers. */
  newFindings: Finding[];
  /** Baseline keys whose count exceeds the scan's count (including fixed findings). */
  stale: string[];
  /** Baseline keys that are not valid `<file>:<rule>:<line>` identities. */
  malformed: string[];
  exitCode: 0 | 1;
};

const SOURCE_EXT = /\.(tsx|ts|jsx|js|mjs|cjs|css)$/;

/**
 * Emoji: default-presentation pictographs, text symbols promoted to emoji
 * with U+FE0F, and keycap sequences. Plain `↗`, `©` and `→` stay allowed:
 * they are typographic symbols, not emoji.
 */
const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[#*0-9]\uFE0F?\u20E3/u;

/** A native HTML `<select>`; JSX's styled `<Select>` primitive is allowed. */
const NATIVE_SELECT = /<select(?=[\s/>]|$)/;
const EM_DASH = /—/;

/** The allow comment, with an optional rule name after the colon. */
const ALLOW = /boop-allow-source-lint(?:\s*:\s*([\w-]+))?/;

/** Where a CSSProperties object begins: a JSX `style=` or a typed literal. */
const STYLE_START = /\bstyle\s*=\s*\{\s*\{?|\bCSSProperties\s*=\s*\{/;

/** A `px` length or hex colour inside one CSS declaration value. */
const PX_VALUE = /\b\d+(?:\.\d+)?px\b/i;
const HEX_VALUE = /#[0-9a-fA-F]{3,8}\b/;

/**
 * Does one line carry a CSS declaration with a hard-coded `px` or hex value?
 *
 * Splitting on declaration boundaries once and testing each value with
 * single-pass patterns keeps the scan linear (Sonar typescript:S8786);
 * one regex with optional quotes and a lazy value wildcard backtracks
 * super-linearly on long style lines.
 */
function hasRawStyleValue(line: string): boolean {
  for (const part of line.split(/[{};,]/)) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const value = part.slice(colon + 1);
    if (PX_VALUE.test(value) || HEX_VALUE.test(value)) return true;
  }
  return false;
}

function isAllowed(line: string, rule: SourceRule): boolean {
  const match = ALLOW.exec(line);
  if (!match) return false;
  return !match[1] || match[1] === rule;
}

function braceDelta(line: string): number {
  let delta = 0;
  for (const ch of line) {
    if (ch === "{") delta += 1;
    else if (ch === "}") delta -= 1;
  }
  return delta;
}

/** Every source file under a directory, skipping build and install trees. */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next" || entry.name === ".git") {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (SOURCE_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

/** The rules that fire on one line, given whether it is inside a style object. */
function rulesForLine(line: string, inStyle: boolean): SourceRule[] {
  const rules: SourceRule[] = [];
  if (NATIVE_SELECT.test(line)) rules.push("native-select");
  if (EMOJI.test(line)) rules.push("emoji");
  if (EM_DASH.test(line)) rules.push("em-dash");
  if (inStyle && hasRawStyleValue(line)) rules.push("raw-style-value");
  return rules.filter((rule) => !isAllowed(line, rule));
}

function scanFile(file: string, repoRoot: string, findings: Finding[]): void {
  const lines = readFileSync(file, "utf8").split("\n");
  let styleDepth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const opensStyleObject = styleDepth === 0 && STYLE_START.test(line);
    const inStyle = styleDepth > 0 || opensStyleObject;
    for (const rule of rulesForLine(line, inStyle)) {
      findings.push({
        file: relative(repoRoot, file),
        line: i + 1,
        rule,
        text: line.trim(),
      });
    }
    if (inStyle) {
      // Clamp at zero so an unbalanced closing brace cannot turn off the
      // style-object check for the rest of the file.
      styleDepth = Math.max(0, styleDepth + braceDelta(line));
    }
  }
}

/** Scan every app's `src` tree through the shared inventory. */
export function scanSourceLint(repoRoot: string): SourceScan {
  const missingRoots: string[] = [];
  const untrackedApps: string[] = [];
  for (const app of APPS) {
    if (!existsSync(join(repoRoot, app.dir, "src"))) {
      missingRoots.push(`${app.dir}/src`);
    }
  }

  // Detect web-* directories that exist on disk but are not in the inventory.
  const inventoryDirs = new Set<string>(APPS.map((a) => a.dir));
  const appsDir = join(repoRoot, "apps");
  let appsDirEntries: string[] = [];
  try {
    appsDirEntries = readdirSync(appsDir);
  } catch (err) {
    // Only a missing apps/ directory is benign; any I/O or permission
    // error must fail closed rather than skip the untracked-app check.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      missingRoots.push(`apps/ (${(err as Error).message})`);
    }
  }
  for (const entry of appsDirEntries) {
    if (entry.startsWith("web-") && !inventoryDirs.has(`apps/${entry}`)) {
      const srcPath = `apps/${entry}/src`;
      if (existsSync(join(repoRoot, srcPath))) {
        untrackedApps.push(`apps/${entry} — add to inventory.ts`);
      }
    }
  }

  if (missingRoots.length > 0 || untrackedApps.length > 0) {
    return { complete: false, missingRoots, untrackedApps };
  }

  const findings: Finding[] = [];
  let filesScanned = 0;
  for (const app of APPS) {
    for (const file of walk(join(repoRoot, app.dir, "src"))) {
      filesScanned += 1;
      scanFile(file, repoRoot, findings);
    }
  }
  return { complete: true, findings, filesScanned };
}

/** A baseline entry's identity: file, rule, and exact trimmed line. */
export function findingKey(finding: Finding): string {
  return `${finding.file}:${finding.rule}:${finding.text}`;
}

/** Count occurrences of each key, so duplicate lines are reconciled by count. */
export function countKeys<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Reconcile scan findings against the frozen baseline as multisets. */
export function reconcileBaseline(
  findings: readonly Finding[],
  baseline: readonly string[],
): BaselineReconciliation {
  const baselineCounts = countKeys(baseline, (key) => key);
  const scanCounts = countKeys(findings, findingKey);
  const seen = new Map<string, number>();
  const newFindings: Finding[] = [];
  for (const finding of findings) {
    const key = findingKey(finding);
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    if (occurrence > (baselineCounts.get(key) ?? 0)) newFindings.push(finding);
  }
  const stale: string[] = [];
  const malformed: string[] = [];
  for (const [key, count] of baselineCounts) {
    // A key must be `<file>:<rule>:<trimmed line>` with all three parts
    // present; a mistyped key is malformed, while a valid key whose
    // finding was fixed is simply a stale (shrinkable) baseline entry.
    const parts = key.split(":");
    if (parts.length < 3 || !parts[0] || !parts[1]) {
      malformed.push(key);
      continue;
    }
    const excess = Math.max(0, count - (scanCounts.get(key) ?? 0));
    for (let i = 0; i < excess; i += 1) stale.push(key);
  }
  return {
    newFindings,
    stale,
    malformed,
    exitCode: newFindings.length > 0 || stale.length > 0 || malformed.length > 0 ? 1 : 0,
  };
}

if (import.meta.main) {
  const scan = scanSourceLint(repoRoot);
  if (!scan.complete) {
    for (const missing of scan.missingRoots) {
      console.error(`FAIL  ${missing} is missing — the source lint did not read it`);
    }
    for (const untracked of scan.untrackedApps) {
      console.error(`FAIL  untracked app: ${untracked}`);
    }
    process.exit(2);
  }

  const { newFindings, stale, malformed, exitCode } = reconcileBaseline(scan.findings, SOURCE_LINT_BASELINE);
  for (const { file, line, rule, text } of newFindings) {
    console.error(`FAIL  ${file}:${line}: ${rule} — ${text.slice(0, 160)}`);
  }
  for (const key of stale) {
    console.error(`FAIL  baseline is stale — remove or update its entry: ${key.slice(0, 160)}`);
  }
  for (const key of malformed) {
    console.error(`FAIL  baseline is malformed — key has no matching scan finding: ${key.slice(0, 160)}`);
  }
  if (exitCode !== 0) {
    console.error(
      `\n${newFindings.length} new source lint violation(s), ${stale.length} stale baseline entry(ies), ${malformed.length} malformed baseline entry(ies). ` +
        `Fix them, or add \`// boop-allow-source-lint: <rule>\` on the offending line with a reason.`,
    );
    process.exit(1);
  }
  console.log(
    `scanned ${scan.filesScanned} source files across ${APPS.length} apps; ` +
      `${SOURCE_LINT_BASELINE.length} grandfathered finding(s), no new violations.`,
  );
}
