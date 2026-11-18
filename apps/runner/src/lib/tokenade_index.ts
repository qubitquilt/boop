// Structural index (Tokenade): build and lookup wire contracts.
//
// Replaces the CodeGraph wrapper. This module owns the CLI payload
// decoders for `index` and `query`; the CLI transport lives in
// `tokenade_cli.ts`, the affected-test policy in
// `tokenade_affected_tests.ts`, and the briefing renderer in
// `tokenade_briefing.ts`. Callers:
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
//     the GitHub token mount and job tokens (see `tokenade_cli.ts`).
//
// CLI facts this module depends on (verified against tokenade 2.0.9):
//
//   - `index --json` prints { files_indexed, symbols, mode, stored }.
//     `stored: true` means the index reached TOKENADE_INDEX_DB, the only
//     store `query` and `impact` read from.
//   - `query <symbol> --json` answers callers by NAME, capped at 5, with
//     `callers_total`. It does not report what a symbol calls, and
//     `--file` does not narrow the caller list (verified: the same
//     callers come back for every file).
//   - `impact <file>... --json` returns `dependents` for one file, or
//     `{ files: [...] }` for several.
//   - The index honours .gitignore. A file the checkout ignores is absent.
//   - `index` does not download the embedding model. `semantic` does,
//     and this module never calls it.
//   - A name or path beginning with "-" is parsed as a flag. Symbol
//     names are validated here; paths are prefixed with `./` in
//     `tokenade_paths.ts`.
//
// The index is built from the PR head checkout, not the base ref. The
// base-ref design CodeGraph used is not reproducible on a depth-limited
// clone; see docs/runner.md "Structural index (Tokenade)" for the
// consequence.

import type { ExecFileLike, FsLike } from "../types.ts";
import { runTokenade, TOKENADE_INDEX_TIMEOUT_MS, TOKENADE_QUERY_TIMEOUT_MS } from "./tokenade_cli.ts";
import { asRecord, num, parseJson } from "./tokenade_json.ts";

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
  /** Whether the CLI returned caller data at all. */
  callersKnown: boolean;
  /** Null when the CLI sent no total: unknown, not zero. */
  callersTotal: number | null;
  /** The CLI cut its answer short. Distinct from the affected-test input cap. */
  outputTruncated: boolean;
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

function toSymbolRefs(v: unknown): TokenadeSymbolRef[] | null {
  if (!Array.isArray(v)) return null;
  const out: TokenadeSymbolRef[] = [];
  for (const entry of v) {
    const o = asRecord(entry);
    if (!o || typeof o.name !== "string" || typeof o.file !== "string") return null;
    out.push({
      name: o.name,
      kind: typeof o.kind === "string" ? o.kind : "unknown",
      filePath: o.file,
      startLine: num(o.line),
    });
  }
  return out;
}

/** Callers may be absent (the CLI returns null when it has no call graph). */
function toCallers(v: unknown): TokenadeCaller[] | null {
  if (v == null) return [];
  if (!Array.isArray(v)) return null;
  const out: TokenadeCaller[] = [];
  for (const entry of v) {
    const o = asRecord(entry);
    if (!o || typeof o.name !== "string" || typeof o.file !== "string") return null;
    out.push({ name: o.name, filePath: o.file, startLine: num(o.line) });
  }
  return out;
}

/**
 * tokenadeLookup asks the index about one symbol and says which kind of
 * "no relation" came back. Callers need the distinction: a symbol the
 * index does not know is a fact about the repo, `invalid` is a fact
 * about the input, and a failed call is a fact about this run.
 */
export type TokenadeLookup =
  | { status: "ok"; relation: TokenadeRelation }
  | { status: "not-found" }
  | { status: "invalid" }
  | { status: "failed" };

export async function tokenadeLookup(
  execFile: ExecFileLike,
  repoDir: string,
  symbol: string,
  timeoutMs = TOKENADE_QUERY_TIMEOUT_MS,
): Promise<TokenadeLookup> {
  if (!SAFE_SYMBOL.test(symbol)) return { status: "invalid" };
  const stdout = await runTokenade(execFile, repoDir, ["query", symbol, "--json"], timeoutMs);
  if (stdout === null) return { status: "failed" };
  const parsed = asRecord(parseJson(stdout));
  if (!parsed) return { status: "failed" };
  // Validate the fields this module reads. An empty object is not a
  // symbol the index does not know; it is a malformed answer, and must
  // not be reported as a successful "not-found".
  if (!Array.isArray(parsed.hits)) return { status: "failed" };
  if (parsed.callers != null && !Array.isArray(parsed.callers)) return { status: "failed" };
  if (parsed.callers_total != null && typeof parsed.callers_total !== "number") {
    return { status: "failed" };
  }
  const targets = toSymbolRefs(parsed.hits);
  if (targets === null) return { status: "failed" };
  const callers = toCallers(parsed.callers);
  if (callers === null) return { status: "failed" };
  if (targets.length === 0) return { status: "not-found" };
  return {
    status: "ok",
    relation: {
      symbol,
      targets,
      callers,
      // An absent caller list or total is "not reported", not "none".
      callersKnown: Array.isArray(parsed.callers) && typeof parsed.callers_total === "number",
      callersTotal: typeof parsed.callers_total === "number" ? parsed.callers_total : null,
      outputTruncated: parsed.truncated === true,
    },
  };
}