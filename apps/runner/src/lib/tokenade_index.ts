// Structural index (Tokenade).
//
// Replaces the CodeGraph wrapper. One module owns every `tokenade`
// invocation in the runner, because the CLI is a third-party binary
// with its own opinions about where it writes and what it prints.
// Callers:
//
//   - workflow_macro_stages.ts  builds the index once per run, right
//                               after the clone
//   - workflow_context_stages.ts  affected tests + briefing
//   - tools.ts                  the `code_search` agent tool
//
// Everything routes through the injected `execFile`, so tests stub one
// function instead of spawning a binary.
//
// Three rules hold across all of it:
//
//  1. Fail soft. Every helper returns null or an empty result rather
//     than throwing. A review must read the same whether or not the
//     index exists.
//  2. Bounded. Every call carries a timeout and an output cap.
//  3. Minimal env. The child gets an explicit allowlist, never
//     process.env. The runner's environment holds OPENROUTER_API_KEY,
//     GITHUB_APP_* and job tokens.
//
// CLI facts this module depends on (verified against tokenade 2.0.9):
//
//   - `index --json` prints { files_indexed, symbols, mode, stored }.
//     `stored: true` means the index reached TOKENADE_INDEX_DB, the only
//     store `query` and `impact` read from.
//   - `query <symbol> --json` answers callers by NAME, capped at 5, with
//     `callers_total`. It does not report what a symbol calls.
//   - `impact <file>... --json` returns `dependents` for one file, or
//     `{ files: [...] }` for several.
//   - The index honours .gitignore. A file the checkout ignores is absent.
//   - `index` does not download the embedding model. `semantic` does,
//     and this module never calls it.
//   - A name beginning with "-" is parsed as a flag, so symbol names and
//     file paths are validated before they reach argv.
//
// The index is built from the PR head checkout, not the base ref. The
// base-ref design CodeGraph used is not reproducible on a depth-limited
// clone; see docs/runner.md "Structural index (Tokenade)" for the
// consequence.

import path from "node:path";
import type { ExecFileLike, FsLike } from "../types.ts";

/** The binary name, on PATH from the runner image. */
export const TOKENADE_BIN = "tokenade";

/** Index build ceiling. Sized to the review Job's own deadline budget. */
export const TOKENADE_INDEX_TIMEOUT_MS = 5 * 60 * 1000;

/** Query ceiling. A warmed query is well under a second. */
export const TOKENADE_QUERY_TIMEOUT_MS = 20_000;

/**
 * Output cap for one CLI call. `impact` over several changed files
 * returns full dependent lists as JSON, so this is larger than the
 * briefing cap but still bounded.
 */
export const TOKENADE_OUTPUT_CAP_BYTES = 1_000_000;

/** Changed files passed to one `impact` call. Keeps argv well inside ARG_MAX. */
const AFFECTED_FILES_CAP = 500;

/**
 * Environment the CLI may read from the runner. The database and
 * stash paths are set by the image to a per-run writable volume;
 * anything else is withheld.
 */
const CHILD_ENV_ALLOWLIST = [
  "TOKENADE_CONFIG_DIR",
  "TOKENADE_INDEX_DB",
  "TOKENADE_SEMANTIC_DB",
  "TOKENADE_DEDUP_DB",
  "TOKENADE_FOLD_STORE_DB",
  "TOKENADE_FILE_SEARCH_DB",
  "TOKENADE_STASH_DIR",
] as const;

/** The child's environment. An allowlist, not an inheritance. */
function childEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: process.env.NODE_ENV,
    // A Job never self-updates: the binary is pinned by digest in the image.
    TOKENADE_NO_AUTO_UPDATE: "1",
    TOKENADE_NO_STAR_INVITE: "1",
  } as NodeJS.ProcessEnv;
  for (const name of CHILD_ENV_ALLOWLIST) {
    const v = process.env[name];
    if (typeof v === "string" && v !== "") out[name] = v;
  }
  return out;
}

/** Result of one index build. Logged and carried into the run stats. */
export interface TokenadeIndexResult {
  built: boolean;
  elapsedMs: number;
  filesIndexed: number;
  symbolCount: number;
  /** Set when the step failed; the review continues without the index. */
  error: string | null;
}

/** Index shape the run stats report, read once at build time. */
export interface TokenadeIndexStats {
  fileCount: number;
  symbolCount: number;
  /** Size of TOKENADE_INDEX_DB on disk, or null when it could not be read. */
  dbSizeBytes: number | null;
  indexMs: number;
}

/** One symbol definition. */
export interface TokenadeSymbolRef {
  name: string;
  kind: string;
  filePath: string;
  startLine: number;
}

/** One caller of a symbol, by name. */
export interface TokenadeCaller {
  name: string;
  filePath: string;
  startLine: number;
}

/** A resolved `query` result. */
export interface TokenadeRelation {
  symbol: string;
  targets: TokenadeSymbolRef[];
  callers: TokenadeCaller[];
  callersTotal: number;
  truncated: boolean;
}

/** The briefing block, rendered for the expert prompts. */
export interface TokenadeBriefing {
  /** Rendered, size-capped prompt block. */
  text: string;
  /** Symbols actually resolved. */
  symbolCount: number;
  /** Changed files the index had no symbol for. */
  unresolved: number;
}

/**
 * Hard cap on the rendered briefing.
 *
 * The block is prepended to THREE expert prompts plus the narrator's,
 * so a 4 KB block costs ~16 KB of context per run before any expert has
 * reasoned about anything.
 */
export const TOKENADE_BRIEFING_CAP_BYTES = 4096;

/** Symbols resolved per briefing. The byte cap is the backstop. */
const BRIEFING_MAX_SYMBOLS = 12;

/** Caller paths listed per symbol. */
const BRIEFING_MAX_PATHS = 4;

/** Suffix appended when the briefing is cut. Reserved from the cap. */
const TRUNCATION_NOTICE = "\n  ... (briefing truncated)\n</code-graph>";

/**
 * Directories under a checkout that hold structural-index state. The
 * read_file denylist covers them: `.tokenade/` is the CLI's scratch
 * directory, `.codegraph/` the legacy one.
 */
export const INDEX_STATE_DIRS = [".tokenade", ".codegraph"] as const;

/**
 * Names the CLI can take as a positional without it being read as a
 * flag: a letter, `_` or `$` first, then identifier characters. Unicode
 * letters are allowed, because identifiers in some repos are not ASCII.
 * A leading `-` never matches.
 */
const SAFE_SYMBOL = /^[\p{L}_$][\p{L}\p{N}_$.]*$/u;

/** Parse a CLI JSON payload, returning null for anything that is not one. */
function parseJson(stdout: string | null): unknown {
  if (!stdout) return null;
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function strings(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.length > 0);
}

/**
 * runTokenade is the single exec seam. Returns stdout, or null on any
 * failure: non-zero exit, spawn error, timeout.
 */
async function runTokenade(
  execFile: ExecFileLike,
  repoDir: string,
  args: string[],
  timeoutMs: number,
): Promise<string | null> {
  try {
    const out = await execFile(TOKENADE_BIN, args, {
      cwd: repoDir,
      timeout: timeoutMs,
      maxBuffer: TOKENADE_OUTPUT_CAP_BYTES,
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (typeof out?.exitCode === "number" && out.exitCode !== 0) return null;
    return String(out?.stdout ?? "");
  } catch {
    return null;
  }
}

/**
 * buildTokenadeIndex builds the index for a checkout. Never throws.
 *
 * `stored: false` is a failure even with exit 0: the other commands
 * read the store, so an index that did not reach it answers nothing.
 */
export async function buildTokenadeIndex(
  execFile: ExecFileLike,
  repoDir: string,
  timeoutMs = TOKENADE_INDEX_TIMEOUT_MS,
): Promise<TokenadeIndexResult> {
  const started = Date.now();
  const stdout = await runTokenade(execFile, repoDir, ["index", "--json"], timeoutMs);
  const elapsedMs = Date.now() - started;
  if (stdout === null) {
    return {
      built: false,
      elapsedMs,
      filesIndexed: 0,
      symbolCount: 0,
      error: `tokenade index exited non-zero or timed out after ${timeoutMs}ms`,
    };
  }
  const parsed = asRecord(parseJson(stdout));
  if (!parsed || parsed.stored !== true) {
    return {
      built: false,
      elapsedMs,
      filesIndexed: 0,
      symbolCount: 0,
      error: "tokenade index did not reach the index store (stored: false)",
    };
  }
  return {
    built: true,
    elapsedMs,
    filesIndexed: num(parsed.files_indexed),
    symbolCount: num(parsed.symbols),
    error: null,
  };
}

/**
 * True when a path exists in the checkout. A seam with no stat cannot
 * tell, so it keeps the path; a stat error means the path is gone.
 */
async function fileExists(fs: FsLike, p: string): Promise<boolean> {
  if (!fs.stat) return true;
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * tokenadeIndexDbSize reads the index database's size, or null.
 * A permission problem must not fail a review.
 */
export async function tokenadeIndexDbSize(fs: FsLike, dbPath: string | undefined): Promise<number | null> {
  if (!dbPath) return null;
  try {
    const st = await fs.stat?.(dbPath);
    return st && typeof st.size === "number" ? st.size : null;
  } catch {
    return null;
  }
}

function toSymbolRefs(v: unknown): TokenadeSymbolRef[] {
  if (!Array.isArray(v)) return [];
  const out: TokenadeSymbolRef[] = [];
  for (const entry of v) {
    const o = asRecord(entry);
    if (!o || typeof o.name !== "string" || typeof o.file !== "string") continue;
    out.push({
      name: o.name,
      kind: typeof o.kind === "string" ? o.kind : "unknown",
      filePath: o.file,
      startLine: num(o.line),
    });
  }
  return out;
}

function toCallers(v: unknown): TokenadeCaller[] {
  if (!Array.isArray(v)) return [];
  const out: TokenadeCaller[] = [];
  for (const entry of v) {
    const o = asRecord(entry);
    if (!o || typeof o.name !== "string" || typeof o.file !== "string") continue;
    out.push({ name: o.name, filePath: o.file, startLine: num(o.line) });
  }
  return out;
}

/**
 * tokenadeRelation resolves one symbol's definitions and callers.
 *
 * Returns null for an unsafe name, an unknown symbol, or a failed call.
 * Callers treat null as "no structural data", not as an error.
 */
export async function tokenadeRelation(
  execFile: ExecFileLike,
  repoDir: string,
  symbol: string,
  timeoutMs = TOKENADE_QUERY_TIMEOUT_MS,
): Promise<TokenadeRelation | null> {
  if (!SAFE_SYMBOL.test(symbol)) return null;
  const parsed = asRecord(
    parseJson(await runTokenade(execFile, repoDir, ["query", symbol, "--json"], timeoutMs)),
  );
  if (!parsed) return null;
  const targets = toSymbolRefs(parsed.hits);
  if (targets.length === 0) return null;
  return {
    symbol,
    targets,
    callers: toCallers(parsed.callers),
    callersTotal: num(parsed.callers_total),
    truncated: parsed.truncated === true,
  };
}

/**
 * Test-file convention, by path. The index reports dependents, not
 * tests, so "affected tests" is the dependent set narrowed to paths a
 * test runner would pick up. Covers the layouts the repos this runner
 * reviews use: JS/TS suffixes, Go and Python and Ruby suffixes, and
 * test/ and tests/ directories.
 */
const TEST_PATH =
  /(^|\/)(__tests__|tests?|specs?)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb)$|(^|\/)test_[^/]*\.py$|_spec\.rb$/;

export function isTestPath(p: string): boolean {
  return TEST_PATH.test(p);
}

function dependentsOf(parsed: unknown): string[] {
  const o = asRecord(parsed);
  if (!o) return [];
  if (Array.isArray(o.files)) {
    return o.files.flatMap((f) => strings(asRecord(f)?.dependents));
  }
  return strings(o.dependents);
}

/**
 * tokenadeAffectedTests maps changed files to the test files that depend
 * on them. Returns [] when the index is absent or the call fails.
 *
 * Changed test files are included: a test that was edited is itself a
 * test to run, which is how the old affected-test answer behaved.
 *
 * A file the PR deletes is in the changed set but not on disk. The CLI
 * exits 1 if any named file is missing, which would void the answer for
 * the whole PR, so only paths that exist in the checkout are passed.
 */
export async function tokenadeAffectedTests(
  execFile: ExecFileLike,
  fs: FsLike,
  repoDir: string,
  changedFiles: string[],
): Promise<string[]> {
  const candidates = changedFiles.filter((f) => f.length > 0 && !f.startsWith("-")).slice(0, AFFECTED_FILES_CAP);
  const present = await Promise.all(
    candidates.map(async (f) => ((await fileExists(fs, path.join(repoDir, f))) ? f : null)),
  );
  const files = present.filter((f): f is string => f !== null);
  if (files.length === 0) return [];
  const parsed = parseJson(
    await runTokenade(execFile, repoDir, ["impact", ...files, "--json"], TOKENADE_QUERY_TIMEOUT_MS),
  );
  const tests = [
    ...files.filter(isTestPath),
    ...dependentsOf(parsed).filter(isTestPath),
  ];
  return [...new Set(tests)];
}

/**
 * changedFilesInRange lists the paths the review range touches. Returns
 * [] on any failure: the briefing is optional by construction.
 */
export async function changedFilesInRange(
  execFile: ExecFileLike,
  repoDir: string,
  range: string,
): Promise<string[]> {
  try {
    const out = await execFile(
      "git",
      ["-c", "core.quotePath=false", "diff", "--name-only", range],
      {
        cwd: repoDir,
        timeout: 20_000,
        maxBuffer: TOKENADE_OUTPUT_CAP_BYTES,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          NODE_ENV: process.env.NODE_ENV,
        } as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (typeof out?.exitCode === "number" && out.exitCode !== 0) return [];
    return String(out?.stdout ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * symbolsFromDiffLines turns changed file paths into the names worth
 * asking about: the basename without its extension. A miss costs one
 * lookup returning nothing, so the cheap approximation is the right trade.
 */
export function symbolsFromDiffLines(files: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const base = path.basename(f).replace(/\.[^.]+$/, "");
    if (!base || seen.has(base)) continue;
    // Skip obvious non-symbols: config, lockfiles, plain data.
    if (/^(package|index|readme|dockerfile|makefile|license|changelog)$/i.test(base)) continue;
    seen.add(base);
    out.push(base);
  }
  return out;
}

/** Render one resolved definition: name, file, caller count, caller paths. */
function renderSymbol(ref: TokenadeSymbolRef, rel: TokenadeRelation): string {
  const where = ref.filePath ? ` (${ref.filePath}:${ref.startLine || "?"})` : "";
  const callerPaths: string[] = [];
  for (const c of rel.callers) {
    if (!callerPaths.includes(c.filePath)) callerPaths.push(c.filePath);
  }
  const shown = callerPaths.slice(0, BRIEFING_MAX_PATHS);
  const more = callerPaths.length - shown.length;
  const total = Math.max(rel.callersTotal, rel.callers.length);
  const callers =
    total === 0
      ? "no callers found"
      : `${total} caller${total === 1 ? "" : "s"}: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
  return `  - ${ref.name}${where} — ${callers}`;
}

/**
 * buildTokenadeBriefing produces the structural context block for the
 * changed files. Counts and paths, never source. Returns null when
 * nothing resolves, so a run with no useful structure renders nothing.
 */
export async function buildTokenadeBriefing(
  execFile: ExecFileLike,
  repoDir: string,
  changedFiles: string[],
  indexedFileCount: number,
): Promise<TokenadeBriefing | null> {
  const wanted = symbolsFromDiffLines(changedFiles).slice(0, BRIEFING_MAX_SYMBOLS);
  if (wanted.length === 0) return null;

  const lines: string[] = [];
  let resolved = 0;
  let unresolved = 0;
  for (const symbol of wanted) {
    const rel = await tokenadeRelation(execFile, repoDir, symbol);
    if (!rel) {
      unresolved++;
      continue;
    }
    // One line per resolved definition, deduped by file.
    const seen = new Set<string>();
    for (const target of rel.targets.slice(0, 2)) {
      if (seen.has(target.filePath)) continue;
      seen.add(target.filePath);
      lines.push(renderSymbol(target, rel));
      resolved++;
    }
  }
  if (resolved === 0) return null;

  const header =
    "<code-graph>\n" +
    `Structural context for the changed files (Tokenade index of the PR checkout, ${indexedFileCount || "?"} files). ` +
    "Counts and paths only — no source. Use read_file or the code_search tool to read anything shown here.\n" +
    `Changed files in this PR: ${changedFiles.length}` +
    (unresolved > 0 ? `; ${unresolved} changed file(s) had no matching symbol in the index.` : ".") +
    "\n";
  let text = header + lines.join("\n") + "\n</code-graph>";

  // The cap is in bytes. Cut on bytes, then drop a partial character
  // the cut left at the end, so the closed form always fits.
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > TOKENADE_BRIEFING_CAP_BYTES) {
    const budget = TOKENADE_BRIEFING_CAP_BYTES - Buffer.byteLength(TRUNCATION_NOTICE);
    text =
      bytes.subarray(0, budget).toString("utf8").replace(/\uFFFD$/, "").trimEnd() + TRUNCATION_NOTICE;
  }
  return { text, symbolCount: resolved, unresolved };
}
