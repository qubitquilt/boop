// Deterministic static-analysis pass (BOOP-363).
//
// Runs the repository's own TypeScript and lint toolchain
// (tsc --noEmit, eslint, oxlint) against the changed files and
// parses the output into findings that join the findings list.
// The sub-stage sits BEFORE the kill filter — the same wiring the
// obligations pass uses — so its findings meet the same gates every
// other finding meets: the kill filter, the validator, and the
// narrator.
//
// The pass is:
//   - classifier-free: no LLM call, no skill catalog
//   - budget-bounded: file + time caps so it cannot blow the
//     Job's activeDeadlineSeconds
//   - fail-soft: a missing or failing toolchain is a silent
//     no-op, never a run failure
//   - scoped: runs on changed files only (ctx.scope.changedFiles,
//     resolved by the scope sub-stage per BOOP-358), and project
//     findings are filtered back to that set
//
// tsc runs project-aware: passing files as arguments makes tsc
// ignore tsconfig.json entirely, which turns path aliases into
// false TS2307 blocking findings and drops the repo's own strict
// flags. Each changed file is mapped to its nearest tsconfig.json
// and one project check runs per distinct config — at most three,
// prioritized by changed-file count; groups beyond the cap are
// DROPPED from tsc coverage (logged), not folded into the
// file-args form, whose false findings would land on exactly the
// changed files. The file-args form survives only for files no
// tsconfig claims (also logged): a repo without a tsconfig has no
// path aliases to mis-resolve.
//
// This is a mechanical sub-stage per ADR-RETRO-C-02. It is NOT
// an LLM lens and requires no skill_index.gen.ts or
// skillvolumes_gen.go regeneration.

import { dirname, isAbsolute, join, relative } from "node:path";
import type { Ctx, Deps, Finding, State } from "../types.ts";

// --- output caps and budgets -------------------------------------------

/** Maximum lines of output per tool before truncation. */
const OUTPUT_LINE_CAP = 500;

/** Maximum time (ms) for a file-args invocation — the tsc fallback
 *  run and the lint tools' chunked invocations. */
const TOOL_TIMEOUT_MS = 30_000;

/** Maximum time (ms) for one project tsc run. A project check is
 *  the repo's own typecheck and can legitimately take longer than
 *  a single-file compile, but it must still stay inside the Job
 *  budget; a killed run costs its partial output, not the review. */
const TSC_PROJECT_TIMEOUT_MS = 60_000;

/** Maximum files passed to one lint invocation. eslint and oxlint
 *  run chunked at this size; tsc runs per tsconfig project instead,
 *  so this budget is the lint tools' alone. */
const FILES_PER_INVOCATION = 20;

/** Maximum distinct tsconfig projects one pass will check. */
const MAX_TSC_PROJECTS = 3;

/** Hard cap on findings the pass emits into state.findings. */
const MAX_FINDINGS = 200;

/** One normalized subprocess result, whatever the execFile seam did. */
type ExecResult = { stdout: string; stderr: string; exitCode: number };

/**
 * runExec normalizes the two execFile outcomes this pass has to tell
 * apart. The production seam is `promisify(child_process.execFile)`,
 * which resolves `{stdout, stderr}` (no exitCode) on exit 0 and
 * REJECTS with `{code, stdout, stderr}` on any other exit. Reading
 * `exitCode` off the resolved value alone would report every tool
 * absent, and treating a rejection as a crash would drop the output
 * of exactly the run that found problems: a linter's contract is
 * inverted — exit non-zero when it has findings. So: a resolution is
 * exit 0; a rejection whose `code` is a number is that exit with its
 * streams; any other rejection (ENOENT, a timeout kill) is a command
 * that did not run — exit 1, empty output.
 */
async function runExec(
  execFile: Deps["execFile"],
  cmd: string,
  args: string[],
  opts: Record<string, unknown>,
): Promise<ExecResult> {
  try {
    const r = await execFile(cmd, args, opts);
    return {
      stdout: String(r?.stdout ?? ""),
      stderr: String(r?.stderr ?? ""),
      exitCode: typeof r?.exitCode === "number" ? r.exitCode : 0,
    };
  } catch (e) {
    const err = e as { code?: unknown; stdout?: unknown; stderr?: unknown };
    if (typeof err?.code !== "number") {
      // Not an exit: ENOENT, a spawn failure, a timeout kill. The
      // streams such an error carries are the partial output of a
      // process that never finished — not a result. They are
      // dropped, so a killed run can never parse into findings.
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    return {
      exitCode: err.code,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
    };
  }
}

// --- tsconfig and node_modules discovery -------------------------------

/**
 * One group of changed files that a single tsconfig project would
 * check. `configDir: null` means no tsconfig.json was found above
 * the file — those files fall back to the bare file-args tsc form.
 */
type TsconfigGroup = { configDir: string | null; files: string[] };

function normalizeRepoRoot(repoDir: string): string {
  return repoDir.length > 1 && repoDir.endsWith("/") ? repoDir.slice(0, -1) : repoDir;
}

function isWithinRepo(dir: string, repoDir: string): boolean {
  const root = normalizeRepoRoot(repoDir);
  return dir === root || dir.startsWith(`${root}/`);
}

/**
 * createRepoUpwardFinder returns a memoized walker that climbs upward
 * from `startDir` to `repoDir` (inclusive, never above `repoDir`) and
 * returns the first directory for which `predicate(dir)` is true, or
 * `null` when none matches. Every visited directory shares the resolved
 * result so sibling lookups do not repeat the walk.
 */
function createRepoUpwardFinder(
  repoDir: string,
  predicate: (dir: string) => Promise<boolean>,
): (startDir: string) => Promise<string | null> {
  const memo = new Map<string, string | null>();
  const root = normalizeRepoRoot(repoDir);
  const repoParent = dirname(root);
  return async (startDir: string): Promise<string | null> => {
    const cached = memo.get(startDir);
    if (cached !== undefined) return cached;

    const visited: string[] = [];
    let found: string | null = null;
    let dir = startDir;
    while (isWithinRepo(dir, root) && dir !== repoParent) {
      const existing = memo.get(dir);
      if (existing !== undefined) {
        found = existing;
        break;
      }
      visited.push(dir);
      if (await predicate(dir)) {
        found = dir;
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    for (const d of visited) memo.set(d, found);
    return found;
  };
}

/**
 * probeNodeModulesDir checks whether `dir/node_modules` is a present,
 * non-empty directory. ENOENT / ENOTDIR return false; any other fs
 * error (EACCES, missing fs seam) throws so the caller fails closed
 * and skips tsc instead of running it against an unverifiable tree.
 */
async function probeNodeModulesDir(
  dir: string,
  fs: Deps["fs"] | undefined,
): Promise<boolean> {
  const nmPath = join(dir, "node_modules");
  if (typeof fs?.stat === "function") {
    try {
      const st = (await fs.stat(nmPath)) as { isDirectory?: () => boolean } | undefined;
      if (typeof st?.isDirectory === "function" && !st.isDirectory()) {
        return false;
      }
      if (typeof fs.readdir === "function") {
        const entries = await fs.readdir(nmPath);
        return entries.length > 0;
      }
      return true;
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw e;
    }
  }
  if (typeof fs?.readdir === "function") {
    try {
      const entries = await fs.readdir(nmPath);
      return entries.length > 0;
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw e;
    }
  }
  throw new Error("fs.stat and fs.readdir are unavailable");
}

/**
 * probeInstalledPackage checks whether `dir/node_modules/<pkgRoot>`
 * exists (following workspace symlinks via stat). Unlike
 * probeNodeModulesDir, an unreadable/missing fs seam returns false so
 * diagnostic filtering stays fail-soft once tsc has already run.
 */
async function probeInstalledPackage(
  dir: string,
  pkgRoot: string,
  fs: Deps["fs"] | undefined,
): Promise<boolean> {
  const pkgPath = join(dir, "node_modules", pkgRoot);
  if (typeof fs?.stat === "function") {
    try {
      await fs.stat(pkgPath);
      return true;
    } catch {
      return false;
    }
  }
  if (typeof fs?.readdir === "function") {
    try {
      await fs.readdir(pkgPath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * createNodeModulesChecker returns a memoized predicate that walks
 * upward from `startDir` to `repoDir` (inclusive, never above
 * `repoDir`) looking for an installed `node_modules` directory.
 * Running `tsc --noEmit` in a checkout without installed dependencies
 * is an environment precondition failure that emits floods of fake
 * TS2307 / TS7026 blocking diagnostics.
 */
function createNodeModulesChecker(
  repoDir: string,
  fs: Deps["fs"] | undefined,
): (startDir: string) => Promise<boolean> {
  const find = createRepoUpwardFinder(repoDir, (dir) => probeNodeModulesDir(dir, fs));
  return async (startDir: string): Promise<boolean> => (await find(startDir)) !== null;
}

/**
 * createPackagePresenceChecker returns a memoized predicate that walks
 * upward from `startDir` to `repoDir` checking whether
 * `node_modules/<pkgRoot>` is installed. Used to distinguish missing
 * dependencies from genuine broken subpath imports on installed
 * packages (e.g. `@boop/ui/deleted-component` or `next/nonexistent`).
 */
function createPackagePresenceChecker(
  repoDir: string,
  fs: Deps["fs"] | undefined,
): (startDir: string, pkgRoot: string) => Promise<boolean> {
  const finders = new Map<string, (startDir: string) => Promise<string | null>>();
  return async (startDir: string, pkgRoot: string): Promise<boolean> => {
    let find = finders.get(pkgRoot);
    if (!find) {
      find = createRepoUpwardFinder(repoDir, (dir) =>
        probeInstalledPackage(dir, pkgRoot, fs),
      );
      finders.set(pkgRoot, find);
    }
    return (await find(startDir)) !== null;
  };
}

/**
 * groupByTsconfig walks up from each changed file to the repo root
 * looking for the nearest tsconfig.json and groups the files by the
 * config that would check them. Discovery is memoized per directory
 * so a 250-file change set does not re-read the same directories.
 * A directory without a tsconfig.json is not an error — the walk
 * continues upward. Any OTHER read failure (EACCES, EISDIR, a broken
 * fs seam) is thrown, because the caller must not mistake "I could
 * not look" for "there is none": the null group routes files to the
 * bare file-args tsc form, which ignores tsconfig.json and would
 * report false blocking errors on a file that does have a config.
 */
async function groupByTsconfig(
  repoDir: string,
  files: readonly string[],
  fs: Deps["fs"],
): Promise<TsconfigGroup[]> {
  const findTsconfig = createRepoUpwardFinder(repoDir, async (dir) => {
    try {
      await fs.readFile(join(dir, "tsconfig.json"));
      return true;
    } catch (e) {
      // Only "it is not there" means "keep walking". Any other
      // error — EACCES, EISDIR, a broken fs seam — means discovery
      // cannot be trusted for this path; it is propagated so the
      // caller never mistakes a configured file for a config-less
      // one and sends it to the tsconfig-ignoring tsc form.
      if ((e as { code?: unknown } | null)?.code !== "ENOENT") throw e;
      return false;
    }
  });

  const groups = new Map<string | null, string[]>();
  for (const file of files) {
    const configDir = await findTsconfig(dirname(join(repoDir, file)));
    const group = groups.get(configDir) ?? [];
    group.push(file);
    groups.set(configDir, group);
  }
  return [...groups].map(([configDir, groupFiles]) => ({
    configDir,
    files: groupFiles,
  }));
}

// --- tool detection ----------------------------------------------------

/**
 * ToolchainPresence summarises which static-analysis tools are
 * available in the reviewed repo's own node_modules.
 */
export type ToolchainPresence = {
  tsc: boolean;
  eslint: boolean;
  oxlint: boolean;
};

/**
 * detectToolchain reports which static-analysis tools are present
 * in the reviewed repo. The probe must mirror the invocation: the
 * pass runs tools through `npx`, which resolves the repo's own
 * node_modules/.bin, so probing a bare command on the PATH would
 * disagree with what actually runs. `--no-install` keeps an absent
 * tool from triggering an npx registry fetch (`tsc` on npm is not
 * typescript) — the probe exits non-zero fast instead. A missing
 * tool is a silent false, never a logged error.
 */
export async function detectToolchain(
  repoDir: string,
  execFile: Deps["execFile"],
): Promise<ToolchainPresence> {
  const probe = (tool: "tsc" | "eslint" | "oxlint"): Promise<boolean> =>
    runExec(execFile, "npx", ["--no-install", tool, "--version"], {
      cwd: repoDir,
      timeout: 10_000,
      maxBuffer: 4 * 1024,
    }).then((r) => r.exitCode === 0);

  const [tsc, eslint, oxlint] = await Promise.all([
    probe("tsc"),
    probe("eslint"),
    probe("oxlint"),
  ]);
  return { tsc, eslint, oxlint };
}

// --- finding emission --------------------------------------------------

/**
 * StaticAnalysisReport summarises one run of the pass.
 */
export type StaticAnalysisReport = {
  /** True when at least one tool ran; false on silent no-op. */
  ran: boolean;
  /** Per-tool exit codes. Absent means the tool did not run. */
  exits: Partial<Record<"tsc" | "eslint" | "oxlint", number>>;
  /** How many findings the pass emitted into state.findings — a
   *  count, named apart from the state's findings LIST. */
  emitted: number;
  /** Human-readable skip reasons recorded during the pass (e.g. missing node_modules). */
  skipped?: string[];
  /** Number of changed-file tsc missing-dependency diagnostics filtered out. */
  filtered?: number;
};

type RawToolOutput = {
  tool: "tsc" | "eslint" | "oxlint";
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Directory tool-reported paths are relative to. tsc project runs
   *  report relative to their config directory; everything else
   *  reports relative to the repo. */
  baseDir?: string;
};

// --- output parsers ----------------------------------------------------

// tsc emits lines like:
//   src/foo.ts(10,5): error TS2345: Argument of type 'string' is not assignable to type 'number'.
//   src/bar.ts: error TS6133: 'unused' is declared but never used.
//
// Parsed by hand: the old `^(.+?)\((\d+)(?:,(\d+))?\):\s+…` regex
// backtracked super-linearly on a long path (SonarQube
// typescript:S8786), and the input is the PR's own code compiled, so
// a hostile line can be as long as the attacker likes.
type TscDiagnostic = {
  path: string;
  line: number;
  severity: "error" | "warning";
  code: string;
  body: string;
};

function readDigits(s: string, from: number): { count: number; end: number } {
  let i = from;
  while (i < s.length) {
    const code = s.charCodeAt(i);
    if (code < 48 || code > 57) break;
    i += 1;
  }
  return { count: i - from, end: i };
}

function skipWhitespace(s: string, from: number): number {
  let i = from;
  while (i < s.length && /\s/.test(s[i]!)) i += 1;
  return i;
}

// parseTscLine reads one tsc diagnostic. The location is the first `(`
// whose suffix completes the grammar — the same position the lazy
// capture chose — and every candidate check is bounded by the run it
// reads, so a line costs O(length).
function parseTscLine(line: string): TscDiagnostic | null {
  for (let open = line.indexOf("("); open > 0; open = line.indexOf("(", open + 1)) {
    let i = open + 1;
    const lineDigits = readDigits(line, i);
    if (lineDigits.count === 0) continue;
    i = lineDigits.end;
    if (line[i] === ",") {
      const col = readDigits(line, i + 1);
      if (col.count === 0) continue;
      i = col.end;
    }
    if (line[i] !== ")") continue;
    if (line[i + 1] !== ":") continue;
    const afterColon = skipWhitespace(line, i + 2);
    if (afterColon === i + 2) continue;
    let severity: "error" | "warning";
    let at = afterColon;
    if (line.startsWith("error", at)) {
      severity = "error";
      at += "error".length;
    } else if (line.startsWith("warning", at)) {
      severity = "warning";
      at += "warning".length;
    } else {
      continue;
    }
    const afterSeverity = skipWhitespace(line, at);
    if (afterSeverity === at) continue;
    if (!line.startsWith("TS", afterSeverity)) continue;
    const codeDigits = readDigits(line, afterSeverity + 2);
    if (codeDigits.count === 0) continue;
    at = codeDigits.end;
    if (line[at] !== ":") continue;
    const afterCode = skipWhitespace(line, at + 1);
    if (afterCode === at + 1) continue;
    const body = line.slice(afterCode);
    if (!body) continue;
    return {
      path: line.slice(0, open),
      line: Number(line.slice(open + 1, lineDigits.end)),
      severity,
      code: line.slice(afterSeverity + 2, codeDigits.end),
      body,
    };
  }
  return null;
}

// Linear scan for `Cannot find module '<specifier>'` (single or double
// quoted) so hostile diagnostic lines never trigger regex backtracking.
function extractMissingModuleSpecifier(body: string): string | null {
  const prefix = "Cannot find module ";
  const idx = body.indexOf(prefix);
  if (idx < 0) return null;
  const quoteIdx = idx + prefix.length;
  const quote = body[quoteIdx];
  if (quote !== "'" && quote !== '"') return null;
  const endQuote = body.indexOf(quote, quoteIdx + 1);
  if (endQuote <= quoteIdx + 1) return null;
  return body.slice(quoteIdx + 1, endQuote);
}

// Relative imports (`./`, `../`, `/`), tsconfig path aliases (`@/`, `~/`),
// and Node package subpath imports (`#`) point at local project files —
// missing them is a real code error. Bare and scoped package names
// (`react`, `next/link`, `@boop/ui`) live in `node_modules`.
function isExternalModuleSpecifier(spec: string): boolean {
  if (!spec) return false;
  if (
    spec === "." ||
    spec === ".." ||
    spec.startsWith("./") ||
    spec.startsWith("../") ||
    spec.startsWith("/") ||
    spec.startsWith("@/") ||
    spec.startsWith("~/") ||
    spec.startsWith("#")
  ) {
    return false;
  }
  return true;
}

// Extract the package root directory under `node_modules` for a bare or
// scoped external specifier (`@scope/pkg/subpath` -> `@scope/pkg`,
// `pkg/subpath` -> `pkg`, `node:fs` -> `@types/node`). Returns null for
// local/relative/alias specifiers or malformed scoped names.
function externalPackageRoot(spec: string): string | null {
  if (!isExternalModuleSpecifier(spec)) return null;
  if (spec.startsWith("node:")) return "@types/node";
  if (spec.startsWith("@")) {
    const firstSlash = spec.indexOf("/");
    if (firstSlash <= 1) return null;
    const secondSlash = spec.indexOf("/", firstSlash + 1);
    const scopePkg = secondSlash < 0 ? spec : spec.slice(0, secondSlash);
    return scopePkg.length > firstSlash + 1 ? scopePkg : null;
  }
  const slash = spec.indexOf("/");
  return slash < 0 ? spec : spec.slice(0, slash);
}

// Diagnostics that directly signal uninstalled external packages or
// missing JSX / `@types/*` ambient declarations in a partial workspace.
// For `TS2307`/`TS2792`, checks whether `node_modules/<pkgRoot>` is
// installed: if the package IS installed, a broken subpath import (like
// `@boop/ui/deleted-component` or `next/nonexistent`) is a real error
// and is kept; if the package is absent, it is a missing-dependency
// artifact and is filtered.
async function isDirectMissingDepDiagnostic(
  diag: TscDiagnostic,
  fileDir: string,
  isPackageInstalled: (startDir: string, pkgRoot: string) => Promise<boolean>,
): Promise<boolean> {
  if (diag.code === "2307" || diag.code === "2792") {
    const spec = extractMissingModuleSpecifier(diag.body);
    if (!spec) return false;
    const pkgRoot = externalPackageRoot(spec);
    if (!pkgRoot) return false;
    return !(await isPackageInstalled(fileDir, pkgRoot));
  }
  if (diag.code === "2688" || diag.code === "2875") {
    return true;
  }
  if (diag.code === "7026" && diag.body.includes("IntrinsicElements")) {
    return true;
  }
  return false;
}

// Downstream cascade diagnostics emitted on a file that ALREADY hit a
// direct missing-dependency diagnostic in the same `tsc` run (e.g.
// untyped JSX event handler params `TS7006`, missing React `children`
// `TS2741`, missing `JSX`/`React` namespaces). Never applied to files
// without a direct missing-dependency error so genuine type errors keep
// surfacing.
function isCascadeMissingDepDiagnostic(diag: TscDiagnostic): boolean {
  if (diag.code === "7006" || diag.code === "7031" || diag.code === "2786") {
    return true;
  }
  if (diag.code === "2741" && diag.body.includes("'children'")) {
    return true;
  }
  if (
    diag.code === "2503" &&
    (diag.body.includes("'JSX'") ||
      diag.body.includes("'React'") ||
      diag.body.includes("'NodeJS'"))
  ) {
    return true;
  }
  if (
    diag.code === "2304" &&
    (diag.body.includes("'React'") || diag.body.includes("'JSX'"))
  ) {
    return true;
  }
  return false;
}

type TscParseResult = {
  findings: Finding[];
  filteredPaths: string[];
};

async function parseTsc(
  stdout: string,
  repoDir: string,
  isPackageInstalled: (startDir: string, pkgRoot: string) => Promise<boolean>,
  rebase?: (p: string) => string,
): Promise<TscParseResult> {
  const parsed: Array<TscDiagnostic & { rebasedPath: string; directMissing: boolean }> = [];
  const filesWithMissingDeps = new Set<string>();
  for (const diagLine of stdout.split("\n")) {
    const diag = parseTscLine(diagLine);
    if (!diag) continue;
    if (!diag.path || !Number.isInteger(diag.line) || diag.line <= 0) continue;
    // The id and the path are both built from the FINAL repo-relative
    // location: the kill filter, the evidence pack, and the verdict
    // map key on the id, and a config-relative path in the id would
    // collide across two packages reporting the same src/x.ts.
    const rebasedPath = rebase ? rebase(diag.path) : diag.path;
    const fileDir = dirname(join(repoDir, rebasedPath));
    const directMissing = await isDirectMissingDepDiagnostic(
      diag,
      fileDir,
      isPackageInstalled,
    );
    if (directMissing) {
      filesWithMissingDeps.add(rebasedPath);
    }
    parsed.push({ ...diag, rebasedPath, directMissing });
  }

  const findings: Finding[] = [];
  const filteredPaths: string[] = [];
  for (const diag of parsed) {
    if (
      diag.directMissing ||
      (filesWithMissingDeps.has(diag.rebasedPath) &&
        isCascadeMissingDepDiagnostic(diag))
    ) {
      filteredPaths.push(diag.rebasedPath);
      continue;
    }
    const { rebasedPath: path, line, severity, code, body } = diag;
    findings.push({
      id: `static-tsc-${path}:${line}:${code}`,
      expert: "static-analysis",
      severity: severity === "error" ? "blocking" : "optional",
      title: `TypeScript ${code}: ${body.trim()}`,
      body: `\`tsc --noEmit\` reported: \`${path}:${line}: ${body.trim()}\``,
      path,
      line,
    });
  }
  return { findings, filteredPaths };
}

// eslint --format compact emits one line per finding:
//   /work/repo/src/foo.ts: line 10, col 5, Error - Argument of type 'string' is not assignable to type 'number' (@typescript-eslint/assignable)
// Severity is capitalized. The trailing `(rule)` is omitted on a fatal
// parse error. The trailing summary ("1 problem") does not match the
// shape and is ignored.
const ESLINT_COMPACT_RE =
  /^(.+?): line (\d+), col (\d+), (Error|Warning) - (.+?)(?: \(([\w@/-]+)\))?$/gm;

function parseEslint(stdout: string, rebase?: (p: string) => string): Finding[] {
  const findings: Finding[] = [];
  let m: RegExpExecArray | null;
  ESLINT_COMPACT_RE.lastIndex = 0;
  while ((m = ESLINT_COMPACT_RE.exec(stdout)) !== null) {
    const [, rawPath, lineStr, colStr, severity, message, rule] = m;
    const line = Number.parseInt(lineStr ?? "", 10);
    if (!rawPath || !severity || !message || !Number.isInteger(line) || line <= 0) continue;
    const path = rebase ? rebase(rawPath) : rawPath;
    findings.push({
      id: `static-eslint-${path}:${line}:${rule ?? "unknown"}`,
      expert: "static-analysis",
      severity: severity === "Error" ? "blocking" : "optional",
      title: `ESLint${rule ? ` (${rule})` : ""}: ${message.trim()}`,
      body: `\`eslint\` reported at \`${path}:${line}:${colStr ?? "?"}\`:\n${message.trim()}${rule ? `\nRule: \`${rule}\`` : ""}`,
      path,
      line,
    });
  }
  return findings;
}

// oxlint --format json emits one object carrying a diagnostics array
// (verified against oxlint 1.89):
//   { "diagnostics": [{ "message": "Function 'f' is declared but never used.",
//     "code": "eslint(no-unused-vars)", "severity": "warning",
//     "filename": "src/foo.ts",
//     "labels": [{ "span": { "line": 1, "column": 10, ... } }] }] }
// Older releases emitted a bare diagnostics array; both shapes parse.
// The position comes from the first labeled span (1-based). A `code`
// may be absent (syntax-level diagnostics carry none) and is named
// `plugin(rule)` — the plugin prefix is stripped for the title.
interface OxlintSpan {
  line?: number;
  column?: number;
}

interface OxlintDiagnostic {
  filename?: string;
  file?: string;
  message?: string;
  code?: string | { id?: string };
  rule?: string;
  severity?: string;
  labels?: Array<{ span?: OxlintSpan }>;
  line?: number;
  column?: number;
}

// "eslint(no-unused-vars)" → "no-unused-vars"; a bare rule name passes through.
function oxlintRuleName(issue: OxlintDiagnostic): string | undefined {
  const raw = issue.code ?? issue.rule;
  if (typeof raw === "string") {
    const m = /^[a-zA-Z0-9_-]+\((.+)\)$/.exec(raw);
    return m ? m[1] : raw;
  }
  if (raw && typeof raw === "object" && typeof raw.id === "string") return raw.id;
  return undefined;
}

function parseOxlint(stdout: string, rebase?: (p: string) => string): Finding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // Not JSON — fall back to the eslint compact parser, which
    // oxlint's eslint-style text output resembles.
    return parseEslint(stdout, rebase);
  }
  const diagnostics: OxlintDiagnostic[] = Array.isArray(parsed)
    ? (parsed as OxlintDiagnostic[])
    : Array.isArray((parsed as { diagnostics?: OxlintDiagnostic[] })?.diagnostics)
      ? (parsed as { diagnostics: OxlintDiagnostic[] }).diagnostics
      : [];

  const findings: Finding[] = [];
  for (const issue of diagnostics) {
    if (!issue || typeof issue !== "object") continue;
    const path = typeof issue.filename === "string"
      ? issue.filename
      : typeof issue.file === "string"
        ? issue.file
        : null;
    if (!path) continue;
    const span = issue.labels?.find((l) => l?.span && typeof l.span.line === "number")?.span;
    const line = typeof issue.line === "number" ? issue.line : span?.line;
    if (typeof line !== "number" || !Number.isInteger(line) || line <= 0) continue;
    const column = typeof issue.column === "number" ? issue.column : span?.column;
    const rule = oxlintRuleName(issue);
    const finalPath = rebase ? rebase(path) : path;
    findings.push({
      id: `static-oxlint-${finalPath}:${line}:${rule ?? "unknown"}`,
      expert: "static-analysis",
      severity: issue.severity === "error" ? "blocking" : "optional",
      title: `oxlint${rule ? ` (${rule})` : ""}: ${(issue.message ?? "").trim()}`,
      body: `\`oxlint\` reported at \`${finalPath}:${line}:${typeof column === "number" ? column : "?"}\`:\n${(issue.message ?? "").trim()}${rule ? `\nRule: \`${rule}\`` : ""}`,
      path: finalPath,
      line,
    });
  }
  return findings;
}

// --- public API --------------------------------------------------------

/**
 * runStaticAnalysis is the entry point. It:
 *   1. Detects the toolchain.
 *   2. Runs each available tool against the changed files.
 *   3. Parses output into findings and appends them to state.findings.
 *   4. Returns a small report for the run log.
 *
 * The pass is fail-soft: any error becomes a zero-finding no-op and
 * never aborts the run.
 */
export async function runStaticAnalysis(
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<StaticAnalysisReport> {
  const repoDir = ctx.repoDir || deps.paths?.repoDir || "";
  if (!repoDir) {
    return { ran: false, exits: {}, emitted: 0 };
  }

  // Use the resolved scope's changed files (BOOP-358), or fall back
  // to ctx.changedPaths. Both are set by the scope sub-stage before
  // this stage runs.
  const changedFiles: readonly string[] =
    ctx.scope?.changedFiles ?? ctx.changedPaths ?? [];
  if (changedFiles.length === 0) {
    return { ran: false, exits: {}, emitted: 0 };
  }

  const execFile = deps.execFile;
  if (typeof execFile !== "function") {
    return { ran: false, exits: {}, emitted: 0 };
  }

  const presence = await detectToolchain(repoDir, execFile);
  if (!presence.tsc && !presence.eslint && !presence.oxlint) {
    deps.log?.("static-analysis", "no toolchain detected; skipping");
    return { ran: false, exits: {}, emitted: 0 };
  }

  deps.log?.("static-analysis", "toolchain present", {
    tsc: presence.tsc,
    eslint: presence.eslint,
    oxlint: presence.oxlint,
    files: changedFiles.length,
  });

  // Build the file lists. tsc gets the TypeScript/JavaScript files;
  // eslint and oxlint get the same filter — a docs-only change set
  // must not feed .md files to a JS linter, where an ignored-file
  // warning would parse into a bogus finding the autofix stage
  // could then select.
  const JS_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
  const tscFiles = changedFiles.filter((f) => JS_RE.test(f));
  const lintFiles = changedFiles.filter((f) => JS_RE.test(f));

  const runs: Array<() => Promise<RawToolOutput>> = [];
  const skippedReasons = new Set<string>();

  if (presence.tsc && tscFiles.length > 0) {
    // tsc is project-aware. Passing files as arguments makes tsc
    // ignore tsconfig.json entirely: path aliases turn into false
    // TS2307 blocking findings and the repo's own strict flags never
    // apply. So each changed file is mapped to its nearest
    // tsconfig.json and one project check runs per distinct config.
    //
    // Discovery failure is NOT a "no configs" answer. The bare
    // file-args form ignores tsconfig.json, so running it on files
    // whose config could not be read would post false blocking
    // findings — the exact failure this pass exists to avoid. When
    // discovery fails, tsc is skipped for the run and said so; the
    // lint tools still run.
    let groups: TsconfigGroup[] | null = null;
    try {
      groups = await groupByTsconfig(repoDir, tscFiles, deps.fs);
    } catch (e) {
      skippedReasons.add("tsc: tsconfig discovery failed");
      deps.log?.("static-analysis", "tsconfig discovery failed; skipping tsc", {
        files: tscFiles.length,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    // Spend the project-run budget where the changed files
    // concentrate: the configs covering the most files get the
    // project checks. Groups beyond the cap are DROPPED, not folded
    // into the file-args form — that form ignores tsconfig.json, and
    // its false TS2307s would land on exactly the changed files the
    // changed-set filter keeps. The dropped coverage is logged.
    const withConfig = (groups ?? [])
      .filter((g) => g.configDir !== null)
      .sort((a, b) => b.files.length - a.files.length);
    const projectRuns = withConfig.slice(0, MAX_TSC_PROJECTS);
    const droppedConfigs = withConfig.slice(MAX_TSC_PROJECTS);
    if (droppedConfigs.length > 0) {
      deps.log?.("static-analysis", "tsconfig project cap reached; dropping tsc coverage for some files", {
        configs: droppedConfigs.length,
        files: droppedConfigs.reduce((n, g) => n + g.files.length, 0),
      });
    }
    // Files the walk found no config for fall back to the bare
    // file-args form. That is honest here and only here: a file with
    // no tsconfig above it has no path aliases to mis-resolve. Files
    // whose discovery FAILED are not in this list — groups is null
    // and nothing falls back. Logged either way.
    const fallbackFiles = groups?.find((g) => g.configDir === null)?.files ?? [];

    // Precondition check (#1512): running `tsc --noEmit` in a checkout
    // without installed `node_modules` floods the review with fake
    // missing-dependency TS2307/TS7026 blocking errors. Skip any
    // project or fallback file that has no installed `node_modules` at
    // or above it (up to `repoDir`), and fail closed if the check
    // itself errors.
    const hasNodeModules = createNodeModulesChecker(repoDir, deps.fs);
    const runnableProjects: TsconfigGroup[] = [];
    let skippedMissingNodeModulesProjects = 0;
    let nodeModulesCheckFailed = false;
    for (const g of projectRuns) {
      const configDir = g.configDir as string;
      try {
        if (await hasNodeModules(configDir)) {
          runnableProjects.push(g);
        } else {
          skippedMissingNodeModulesProjects += 1;
        }
      } catch (e) {
        nodeModulesCheckFailed = true;
        skippedReasons.add("tsc: node_modules check failed");
        deps.log?.("static-analysis", "node_modules check failed; skipping tsc", {
          configDir,
          error: e instanceof Error ? e.message : String(e),
        });
        break;
      }
    }

    const runnableFallbackFiles: string[] = [];
    let skippedMissingNodeModulesFallback = 0;
    if (!nodeModulesCheckFailed && fallbackFiles.length > 0) {
      for (const file of fallbackFiles) {
        try {
          if (await hasNodeModules(dirname(join(repoDir, file)))) {
            runnableFallbackFiles.push(file);
          } else {
            skippedMissingNodeModulesFallback += 1;
          }
        } catch (e) {
          nodeModulesCheckFailed = true;
          skippedReasons.add("tsc: node_modules check failed");
          deps.log?.("static-analysis", "node_modules check failed; skipping tsc", {
            file,
            error: e instanceof Error ? e.message : String(e),
          });
          break;
        }
      }
    }

    if (
      skippedMissingNodeModulesProjects > 0 ||
      skippedMissingNodeModulesFallback > 0
    ) {
      skippedReasons.add("tsc: node_modules not installed");
      deps.log?.("static-analysis", "node_modules not installed; skipping tsc", {
        projects: skippedMissingNodeModulesProjects,
        fallbackFiles: skippedMissingNodeModulesFallback,
      });
    }

    if (!nodeModulesCheckFailed) {
      if (runnableFallbackFiles.length > 0) {
        deps.log?.("static-analysis", "no tsconfig above some changed files; using the file-args tsc form", {
          files: runnableFallbackFiles.length,
        });
      }

      for (const g of runnableProjects) {
        const configDir = g.configDir as string;
        runs.push(async () => ({
          tool: "tsc" as const,
          baseDir: configDir,
          // -p . with cwd at the config dir checks that project with
          // its own strict flags and path aliases. --pretty false
          // keeps the output to the one-line-per-error shape the
          // parser matches.
          ...(await runExec(execFile, "npx", ["tsc", "--noEmit", "--pretty", "false", "-p", "."], {
            cwd: configDir,
            timeout: TSC_PROJECT_TIMEOUT_MS,
            maxBuffer: 1 << 20,
          })),
        }));
      }
      if (runnableFallbackFiles.length > 0) {
        runs.push(async () => ({
          tool: "tsc" as const,
          ...(await runExec(
            execFile,
            "npx",
            ["tsc", "--noEmit", "--pretty", "false", ...runnableFallbackFiles],
            {
              cwd: repoDir,
              timeout: TOOL_TIMEOUT_MS,
              maxBuffer: OUTPUT_LINE_CAP * 200,
            },
          )),
        }));
      }
    }
  }

  if (presence.eslint && lintFiles.length > 0) {
    for (const batch of chunkFiles(lintFiles, FILES_PER_INVOCATION)) {
      const f = batch;
      runs.push(async () => ({
        tool: "eslint" as const,
        ...(await runExec(execFile, "npx", ["eslint", "--format", "compact", ...f], {
          cwd: repoDir,
          timeout: TOOL_TIMEOUT_MS,
          maxBuffer: OUTPUT_LINE_CAP * 200,
        })),
      }));
    }
  }

  if (presence.oxlint && lintFiles.length > 0) {
    for (const batch of chunkFiles(lintFiles, FILES_PER_INVOCATION)) {
      const f = batch;
      runs.push(async () => ({
        tool: "oxlint" as const,
        ...(await runExec(execFile, "npx", ["oxlint", "--format", "json", ...f], {
          cwd: repoDir,
          timeout: TOOL_TIMEOUT_MS,
          maxBuffer: OUTPUT_LINE_CAP * 200,
        })),
      }));
    }
  }

  if (runs.length === 0) {
    return {
      ran: false,
      exits: {},
      emitted: 0,
      ...(skippedReasons.size > 0 ? { skipped: [...skippedReasons] } : {}),
    };
  }

  const outputs = await Promise.all(runs.map((r) => r()));

  const exits: StaticAnalysisReport["exits"] = {};
  const changedSet = new Set(changedFiles.map((f) => (f.startsWith("./") ? f.slice(2) : f)));
  const perRun: Finding[][] = [];
  const isPackageInstalled = createPackagePresenceChecker(repoDir, deps.fs);
  let filteredCount = 0;

  for (const out of outputs) {
    // Worst exit wins: eslint runs in chunks, and last-write-wins
    // would report a failed chunk as clean because a later chunk
    // exited 0.
    const prev = exits[out.tool];
    if (prev === undefined || out.exitCode > prev) {
      exits[out.tool] = out.exitCode;
    }
    // Tool-reported paths are re-based to repo-relative here, once:
    // a project tsc run reports relative to its own config
    // directory, the lint tools report what they were handed, and
    // the findings' ids and paths must both carry the repo-relative
    // form the diff anchors use.
    const rebase = (reported: string): string => {
      const clean = reported.startsWith("./") ? reported.slice(2) : reported;
      const abs = isAbsolute(clean) ? clean : join(out.baseDir ?? repoDir, clean);
      return relative(repoDir, abs);
    };
    let parsed: Finding[];
    let parsedFiltered = 0;
    if (out.tool === "tsc") {
      const tscResult = await parseTsc(
        out.stdout,
        repoDir,
        isPackageInstalled,
        rebase,
      );
      parsed = tscResult.findings;
      parsedFiltered = tscResult.filteredPaths.length;
      filteredCount += tscResult.filteredPaths.filter((p) => changedSet.has(p)).length;
    } else if (out.tool === "eslint") {
      parsed = parseEslint(out.stdout, rebase);
    } else {
      parsed = parseOxlint(out.stdout, rebase);
    }
    // Scope discipline: a finding on a path outside the changed set
    // is not a finding on this diff — a project tsc run reports the
    // whole project's state, and pre-existing errors elsewhere are
    // noise the kill filter and validator should not have to chew.
    perRun.push(
      parsed.filter((f) => f.path !== undefined && changedSet.has(f.path)),
    );
    if (
      out.exitCode !== 0 &&
      parsed.length === 0 &&
      parsedFiltered === 0 &&
      out.stdout.trim() !== ""
    ) {
      // The tool claimed problems but nothing parsed out of its
      // output — a format this pass does not recognize. A silent
      // zero here would be indistinguishable from a clean run.
      deps.log?.(
        "static-analysis",
        "tool exited non-zero but no findings parsed from its output",
        { tool: out.tool, exitCode: out.exitCode, bytes: out.stdout.length },
      );
    }
  }

  if (filteredCount > 0) {
    deps.log?.("static-analysis", "filtered missing-dependency tsc diagnostics", {
      filtered: filteredCount,
    });
  }

  // Budget cap: at most MAX_FINDINGS findings join state.findings.
  // The trim is round-robin across the runs instead of first-come-
  // first-served, so one noisy tool cannot evict every other tool's
  // findings when the cap bites.
  const total = perRun.reduce((n, g) => n + g.length, 0);
  const capped = capFindings(perRun, MAX_FINDINGS);
  if (total > MAX_FINDINGS) {
    deps.log?.("static-analysis", "finding cap exceeded; truncating", {
      total,
      kept: capped.length,
    });
  }

  state.findings = [...(state.findings ?? []), ...capped];

  // The completion line is the sub-stage's to log, from the report
  // this function returns — one record, not two.
  return {
    ran: true,
    exits,
    emitted: capped.length,
    ...(skippedReasons.size > 0 ? { skipped: [...skippedReasons] } : {}),
    ...(filteredCount > 0 ? { filtered: filteredCount } : {}),
  };
}

/**
 * capFindings interleaves the per-run finding groups round-robin and
 * stops at `cap`, preserving order within each run.
 */
function capFindings(groups: Finding[][], cap: number): Finding[] {
  const out: Finding[] = [];
  for (let round = 0; out.length < cap; round++) {
    let added = false;
    for (const group of groups) {
      if (out.length >= cap) break;
      const finding = group[round];
      if (finding) {
        out.push(finding);
        added = true;
      }
    }
    if (!added) break;
  }
  return out;
}

/** Split an array into chunks of at most `size` elements. The lint
 *  tools run chunked through this helper, so its tests pin the real
 *  call site's budget math. */
export function chunkFiles<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}
