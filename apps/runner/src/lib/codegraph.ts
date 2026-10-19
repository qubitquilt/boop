// BOOP-107/BOOP-88/BOOP-89/BOOP-340: the CodeGraph CLI wrapper.
//
// One module owns every `codegraph` invocation in the runner,
// because the CLI is a third-party binary with opinions about
// prompts, output size and where it puts its database. Callers:
//
//   - init_mode.ts   BOOP-107  build the index at onboarding
//   - workflow.ts    BOOP-108  the briefing sub-stage
//   - tools.ts       BOOP-109  the `code_graph` agent tool
//   - setup.ts       BOOP-110  affected-test lookup
//
// Everything below routes through the injected `execFile`, so
// tests stub one function instead of spawning a binary.
//
// Three rules hold across all of it:
//
//  1. **Fail soft.** Every helper here returns null (or a
//     zero-valued result) rather than throwing. A repo with no
//     graph is the normal case for anything onboarded before
//     BOOP-107, and a review must read byte-identically whether
//     the graph is there or not. Throwing would turn a missing
//     index into a failed review.
//  2. **Bounded.** Every call carries a timeout and a
//     maxBuffer. The CLI's `explore` output is verbatim source
//     and can run to megabytes; an unbounded read is how one call
//     evicts a run's working context.
//  3. **Minimal env.** The child gets an explicit allowlist
//     (PATH / HOME / NODE_ENV), never `process.env`. The runner's
//     environment holds OPENROUTER_API_KEY, GITHUB_APP_* and the
//     dashboard token; handing those to a third-party binary is a
//     needless risk and `run_command` already sets the precedent.
//
// CLI notes worth not rediscovering. Every one was verified by
// running the real v1.6.2 binary against a real index, and every
// wrong form fails SILENTLY — non-zero exit, empty stdout — which
// this module reads as "no graph" and no-ops. That is why they
// are pinned by tests.
//
//   - `codegraph index` REFUSES to run before `init` ("Run
//     codegraph init first"). The build is `init`, which creates
//     `.codegraph/` and indexes in one step.
//   - `init` needs `-y` for non-interactive use; it otherwise
//     offers prompts, and a Job has no TTY.
//   - The project dir is NOT a global flag. `init` / `index` /
//     `sync` / `status` take it as a trailing POSITIONAL; the
//     query family (`callers`, `callees`, `impact`, `affected`,
//     `explore`, `node`, `files`, `query`) needs `-p <dir>`.
//     The wrong form is `unknown option` / `too many
//     arguments`. See PROJECT_DIR_AS_FLAG.
//   - `affected` reads its file list from ARGV, not `--stdin`.
//     `--stdin` exists but node's `execFile` has no `input`
//     option, so a stdin call reads EOF and returns nothing.
//   - `explore` has NO `--json`. Only `callers` / `callees` /
//     `impact` / `query` / `files` / `affected` / `status` do.
//     Anything structural parses from those.

import path from "node:path";
import type { ExecFileLike, FsLike } from "../types.ts";

/** The binary name. On PATH from /usr/local/bin/codegraph (BOOP-106). */
export const CODEGRAPH_BIN = "codegraph";

/** Project-relative directory the CLI creates. Doubles as the
 *  "is there a graph?" marker. */
export const CODEGRAPH_DIR = ".codegraph";

/** The SQLite file inside it — what a human means by "the index". */
export const CODEGRAPH_DB = "codegraph.db";

/**
 * BOOP-107: how long the init Job's index build may run.
 *
 * Scaled to the init Job's own budget rather than the review
 * Job's 30-minute ceiling: this step sits behind a full clone
 * and a full `git lfs fetch --all` (which alone is allowed 30
 * min), and the init Job's own `activeDeadlineSeconds` is the
 * real bound. Five minutes clears a large repo — measured at
 * ~9 ms/file wall clock on this repo (495 files, 4.6 s), that is
 * room for roughly 30k files — without letting a pathological
 * tree spend the whole deadline. Revisit against BOOP-107's
 * logged stats from a real tenant PVC, not against a guess.
 */
export const CODEGRAPH_INDEX_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * BOOP-108/BOOP-89: query budget. A warmed query is ~150 ms, so
 * this is not a performance knob — it is the ceiling that stops a
 * hung binary from eating the review Job's deadline.
 */
export const CODEGRAPH_QUERY_TIMEOUT_MS = 20_000;

/**
 * Output cap for a single query. Sized well above a normal
 * response and well below anything that would crowd the context:
 * `callers --json` on a hub symbol runs a few KB; `explore` (no
 * cap of its own) runs to hundreds of KB of source.
 */
export const CODEGRAPH_OUTPUT_CAP_BYTES = 200_000;

/** Stats the briefing renders as counts. BOOP-108. */
export interface CodeGraphStatus {
  initialized: boolean;
  fileCount: number;
  nodeCount: number;
  edgeCount: number;
  dbSizeBytes: number;
  walSizeBytes: number;
}

/** `codegraph status --json`, parsed. All-zero when absent. */
const EMPTY_STATUS: CodeGraphStatus = {
  initialized: false,
  fileCount: 0,
  nodeCount: 0,
  edgeCount: 0,
  dbSizeBytes: 0,
  walSizeBytes: 0,
};

/** One edge in the graph: "who calls this". */
export interface CodeGraphSymbolRef {
  name: string;
  kind: string;
  filePath: string;
  startLine: number;
  language: string;
}

/** A resolved `callers` / `callees` result. */
export interface CodeGraphRelation {
  symbol: string;
  targets: CodeGraphSymbolRef[];
  callers: CodeGraphSymbolRef[];
  callees: CodeGraphSymbolRef[];
  truncated: boolean;
}

/** Result of an index build. BOOP-107 logs these. */
export interface CodeGraphIndexResult {
  built: boolean;
  elapsedMs: number;
  status: CodeGraphStatus;
  /** Set when the step failed; onboarding continues regardless. */
  error: string | null;
}

/** The child's environment. An allowlist, not an inheritance. */
function childEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: process.env.NODE_ENV,
  } as NodeJS.ProcessEnv;
}

/** Absolute path to a repo's index directory. */
export function codeGraphDir(repoDir: string): string {
  return path.join(repoDir, CODEGRAPH_DIR);
}

/**
 * codeGraphIndexPresent is the gate every consumer checks first.
 *
 * It stats the db rather than the directory because `init` leaves
 * the directory in place across re-indexes and a half-written
 * db is worse than none. Any fs error means "no graph" — a
 * permission problem must not fail a review.
 */
export async function codeGraphIndexPresent(fs: FsLike, repoDir: string): Promise<boolean> {
  try {
    const st = await fs.stat?.(path.join(codeGraphDir(repoDir), CODEGRAPH_DB));
    return Boolean(st && st.size > 0);
  } catch {
    return false;
  }
}

/**
 * runCodeGraph is the single exec seam. Returns stdout, or null
 * on any failure — non-zero exit, spawn error, timeout.
 */
/**
 * How each subcommand takes the project directory.
 *
 * The CLI is NOT uniform here, and getting it wrong fails
 * silently — every form exits non-zero with empty stdout, which
 * this module reads as "no graph" and no-ops. Verified against
 * v1.6.2 by running both forms against a real index:
 *
 *   positional [path]   init, index, sync, status
 *   -p / --path <dir>   query, explore, node, files,
 *                       callers, callees, impact, affected
 *
 * Passing `-p` to the first family gives
 * `error: unknown option '-p'`; passing a second positional to
 * the second family gives `too many arguments for 'callers'`.
 *
 * Callers pass `args` without the path and let this add it.
 */
function withProjectDir(args: string[], repoDir: string): string[] {
  const subcommand = args[0] ?? "";
  if (PROJECT_DIR_AS_FLAG.has(subcommand)) {
    return [...args, "-p", repoDir];
  }
  // Positional family: `[path]` is the trailing argument.
  return [...args, repoDir];
}

const PROJECT_DIR_AS_FLAG = new Set([
  "query",
  "explore",
  "node",
  "files",
  "callers",
  "callees",
  "impact",
  "affected",
]);

async function runCodeGraph(
  execFile: ExecFileLike,
  repoDir: string,
  args: string[],
  timeoutMs: number,
): Promise<string | null> {
  try {
    const out = await execFile(CODEGRAPH_BIN, withProjectDir(args, repoDir), {
      timeout: timeoutMs,
      maxBuffer: CODEGRAPH_OUTPUT_CAP_BYTES,
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (typeof out?.exitCode === "number" && out.exitCode !== 0) return null;
    return String(out?.stdout ?? "");
  } catch {
    return null;
  }
}

/** Parse a CLI JSON payload, tolerating the non-JSON it sometimes
 *  emits (progress banners, a bare warning) by returning null. */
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

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Coerce one entry of the CLI's `targets` / `callers` array. */
function toSymbolRef(v: unknown): CodeGraphSymbolRef | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.name !== "string" || typeof o.filePath !== "string") return null;
  return {
    name: o.name,
    kind: typeof o.kind === "string" ? o.kind : "unknown",
    filePath: o.filePath,
    startLine: num(o.startLine),
    language: typeof o.language === "string" ? o.language : "unknown",
  };
}

function toSymbolRefs(v: unknown): CodeGraphSymbolRef[] {
  if (!Array.isArray(v)) return [];
  const out: CodeGraphSymbolRef[] = [];
  for (const entry of v) {
    const ref = toSymbolRef(entry);
    if (ref) out.push(ref);
  }
  return out;
}

/**
 * codeGraphStatus reads index statistics.
 *
 * The CLI answers `initialized: false` with exit 0 when there is
 * no index, so this is safe to call unconditionally.
 */
export async function codeGraphStatus(
  execFile: ExecFileLike,
  repoDir: string,
  timeoutMs = CODEGRAPH_QUERY_TIMEOUT_MS,
): Promise<CodeGraphStatus> {
  const parsed = parseJson(await runCodeGraph(execFile, repoDir, ["status", "--json"], timeoutMs));
  if (!parsed || typeof parsed !== "object") return EMPTY_STATUS;
  const o = parsed as Record<string, unknown>;
  if (o.initialized !== true) return EMPTY_STATUS;
  return {
    initialized: true,
    fileCount: num(o.fileCount),
    nodeCount: num(o.nodeCount),
    edgeCount: num(o.edgeCount),
    dbSizeBytes: num(o.dbSizeBytes),
    walSizeBytes: num(o.walSizeBytes),
  };
}

/**
 * buildCodeGraphIndex creates and populates `.codegraph/` for a
 * repo. BOOP-107 calls this from the init Job; it never throws.
 *
 * The base ref is what gets indexed (the init Job checks out the
 * default branch), which is deliberate: the graph a review reads
 * must describe the code as it existed before the PR, so a PR
 * cannot add a `codegraph.json` that excludes files from the
 * graph used to judge it.
 *
 * A failure is reported, not thrown. Onboarding continues and the
 * repo reviews fine without a graph — a missing index must never
 * be the reason a tenant cannot be onboarded.
 */
export async function buildCodeGraphIndex(
  execFile: ExecFileLike,
  repoDir: string,
  timeoutMs = CODEGRAPH_INDEX_TIMEOUT_MS,
): Promise<CodeGraphIndexResult> {
  const started = Date.now();
  // `init` (not `index`): the latter refuses to run uninitialized.
  // `-y` keeps it non-interactive; a Job has no TTY to answer on.
  const stdout = await runCodeGraph(execFile, repoDir, ["init", "-y"], timeoutMs);
  const elapsedMs = Date.now() - started;
  if (stdout === null) {
    return {
      built: false,
      elapsedMs,
      status: EMPTY_STATUS,
      error: `codegraph init exited non-zero or timed out after ${timeoutMs}ms`,
    };
  }
  const status = await codeGraphStatus(execFile, repoDir);
  if (!status.initialized) {
    return {
      built: false,
      elapsedMs,
      status,
      error: "codegraph init produced no index (status reports initialized: false)",
    };
  }
  return { built: true, elapsedMs, status, error: null };
}

/**
 * codeGraphRelation resolves one symbol's callers and callees.
 * BOOP-108 (briefing) and BOOP-109 (agent tool) share it.
 *
 * Returns null when the symbol is unknown or the CLI is
 * unavailable — callers treat that as "no structural data" rather
 * than an error.
 *
 * `ambiguous: true` (a name matching more than one symbol, e.g. a
 * free function and an interface method of the same name) is not
 * an error: the CLI unions the results and says so, which is the
 * answer we want for a briefing.
 */
export async function codeGraphRelation(
  execFile: ExecFileLike,
  repoDir: string,
  symbol: string,
  opts: { limit?: number; timeoutMs?: number } = {},
): Promise<CodeGraphRelation | null> {
  const timeoutMs = opts.timeoutMs ?? CODEGRAPH_QUERY_TIMEOUT_MS;
  const limitArg = opts.limit ? ["--limit", String(opts.limit)] : [];
  const callersRaw = parseJson(
    await runCodeGraph(execFile, repoDir, ["callers", symbol, "--json", ...limitArg], timeoutMs),
  );
  const calleesRaw = parseJson(
    await runCodeGraph(execFile, repoDir, ["callees", symbol, "--json", ...limitArg], timeoutMs),
  );
  if (!callersRaw && !calleesRaw) return null;

  const callersObj = (callersRaw ?? {}) as Record<string, unknown>;
  const calleesObj = (calleesRaw ?? {}) as Record<string, unknown>;
  const targets = toSymbolRefs(callersObj.targets ?? calleesObj.targets);
  if (targets.length === 0) return null;

  return {
    symbol,
    targets,
    callers: toSymbolRefs(callersObj.callers),
    callees: toSymbolRefs(calleesObj.callees),
    truncated: calleesObj.truncated === true || callersObj.truncated === true,
  };
}

/**
 * codeGraphSync moves an existing index from base to head.
 * BOOP-108 calls it before briefing so the graph reflects the
 * PR. Returns false when there is nothing to sync or the CLI
 * failed; the briefing renders whatever the base graph says,
 * which is still useful.
 */
export async function codeGraphSync(
  execFile: ExecFileLike,
  repoDir: string,
  timeoutMs = CODEGRAPH_INDEX_TIMEOUT_MS,
): Promise<boolean> {
  return (await runCodeGraph(execFile, repoDir, ["sync"], timeoutMs)) !== null;
}

/** Affected-test mapping. BOOP-110. */
export interface CodeGraphBriefing {
  /** Rendered, size-capped prompt block. */
  text: string;
  /** Symbols actually resolved. */
  symbolCount: number;
  /** Symbols the graph did not resolve. */
  unresolved: number;
}

/**
 * Hard cap on the rendered briefing.
 *
 * This is the number to watch in this whole ticket. The block is
 * prepended to THREE expert prompts plus the narrator's, so a
 * 4 KB block costs ~16 KB of context per run before any expert
 * has reasoned about anything. A dense `explore` dump — which is
 * what the CLI returns by default — would blow that by an order
 * of magnitude and evict the diff.
 */
export const CODEGRAPH_BRIEFING_CAP_BYTES = 4096;

/** Symbols resolved per briefing. Past this the tail is a long
 *  list of increasingly marginal callers.
 *
 *  This is the primary bound. The byte cap below is the backstop
 *  that guarantees the contract; this one keeps the common case
 *  readable, because a block that always renders at the cap is
 *  less useful to the model than one that names the dozen
 *  symbols most worth a look. */
const BRIEFING_MAX_SYMBOLS = 12;

/** Paths listed per symbol's caller set. */
const BRIEFING_MAX_PATHS = 4;

/**
 * Changed files for the briefing, from the review range.
 * Returns [] on any failure — the briefing is optional by
 * construction, so a git problem here must not fail the stage.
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
        maxBuffer: CODEGRAPH_OUTPUT_CAP_BYTES,
        env: childEnv(),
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
 * symbolsFromDiffLines turns changed file paths into the symbol
 * names worth asking about.
 *
 * The graph is queried by symbol name, and the diff gives us
 * paths. Bridging them exactly would mean a per-file symbol
 * listing; the useful approximation is the basename without its
 * extension, which is the conventional name for the thing that
 * file defines. A miss costs one lookup returning nothing — the
 * briefing is a supplement, never a gate — so the cheap
 * approximation is the right trade.
 */
function symbolsFromDiffLines(files: string[]): string[] {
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

/** Render one symbol's line: name, file, caller count, paths. */
function renderSymbol(ref: CodeGraphSymbolRef, rel: CodeGraphRelation): string {
  const where = ref.filePath ? ` (${ref.filePath}:${ref.startLine || "?"})` : "";
  const callerPaths: string[] = [];
  for (const c of rel.callers) {
    if (!callerPaths.includes(c.filePath)) callerPaths.push(c.filePath);
  }
  const shown = callerPaths.slice(0, BRIEFING_MAX_PATHS);
  const more = callerPaths.length - shown.length;
  const callers =
    callerPaths.length === 0
      ? "no callers found"
      : `${callerPaths.length} caller${callerPaths.length === 1 ? "" : "s"}: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
  const calleeCount = rel.callees.length;
  const callees = calleeCount === 0 ? "no callees found" : `${calleeCount} callees`;
  return `  - ${ref.name}${where} — ${callers}; ${callees}`;
}

/** Suffix appended when the briefing is cut. Length is reserved
 *  from the cap so the truncated form still closes the tag. */
const TRUNCATION_NOTICE = "\n  ... (briefing truncated)\n</code-graph>";

/**
 * buildCodeGraphBriefing produces the structural context block.
 * BOOP-108.
 *
 * The shape is deliberate: counts and paths, never source. Every
 * `explore` / `callers` response is dense verbatim code, and this
 * block is multiplied by the dispatch width. The model is told
 * where to look; `read_file` and the `code_graph` tool (BOOP-109)
 * fetch what it finds there.
 *
 * Returns null when there is nothing useful to say — no index, no
 * changed files, or no symbol the graph could resolve. Callers
 * render nothing for null, which is what keeps a flag-off or
 * index-absent run byte-identical to today.
 */
export async function buildCodeGraphBriefing(
  execFile: ExecFileLike,
  fs: FsLike,
  repoDir: string,
  range: string,
  opts: { changedFiles?: string[]; synced?: boolean } = {},
): Promise<CodeGraphBriefing | null> {
  if (!(await codeGraphIndexPresent(fs, repoDir))) return null;

  // The caller may already have resolved the diff (BOOP-110 needs
  // the same list for `affected`, and re-running `git diff` per
  // consumer is a wasted subprocess on the hot path).
  const files = opts.changedFiles ?? (await changedFilesInRange(execFile, repoDir, range));
  if (files.length === 0) return null;

  // Move the index base -> head first, so callers reflect this
  // PR. A failure here is not fatal: the base graph still
  // describes everything the PR did not change, which is the
  // larger share of any diff.
  //
  // `synced: true` skips this when the caller already synced —
  // which is the sub-stage's shape, because BOOP-110's
  // `affected` query must ALSO run post-sync (see the ordering
  // note there). Sync is idempotent but costs a subprocess.
  if (!opts.synced) {
    await codeGraphSync(execFile, repoDir);
  }

  return buildBriefingFromFiles(execFile, repoDir, files);
}

/**
 * buildBriefingFromFiles renders the block for an already-resolved
 * file list. Split out so the narrate stage can reuse it without
 * re-running the diff.
 */
async function buildBriefingFromFiles(
  execFile: ExecFileLike,
  repoDir: string,
  files: string[],
): Promise<CodeGraphBriefing | null> {
  const wanted = symbolsFromDiffLines(files).slice(0, BRIEFING_MAX_SYMBOLS);
  if (wanted.length === 0) return null;

  const lines: string[] = [];
  let resolved = 0;
  let unresolved = 0;
  for (const symbol of wanted) {
    const rel = await codeGraphRelation(execFile, repoDir, symbol);
    if (!rel || rel.targets.length === 0) {
      unresolved++;
      continue;
    }
    // One line per resolved definition, deduped by file so an
    // overloaded name does not repeat the same location.
    const seen = new Set<string>();
    for (const target of rel.targets.slice(0, 2)) {
      if (seen.has(target.filePath)) continue;
      seen.add(target.filePath);
      lines.push(renderSymbol(target, rel));
      resolved++;
    }
  }

  if (resolved === 0) return null;

  const status = await codeGraphStatus(execFile, repoDir);
  const header =
    "<code-graph>\n" +
    `Structural context for the changed files (base-ref index, ${status.fileCount || "?"} files). ` +
    "Counts and paths only — no source. Use read_file or the code_graph tool to read anything shown here.\n" +
    `Changed files in this PR: ${files.length}` +
    (unresolved > 0 ? `; ${unresolved} changed file(s) had no matching symbol in the graph.` : ".") +
    "\n";
  let text = header + lines.join("\n") + "\n</code-graph>";

  if (text.length > CODEGRAPH_BRIEFING_CAP_BYTES) {
    // Reserve room for the notice so the closed form always fits
    // inside the cap — a block that overruns by its own truncation
    // marker is worse than one that truncates a line earlier.
    text =
      text.slice(0, CODEGRAPH_BRIEFING_CAP_BYTES - TRUNCATION_NOTICE.length).trimEnd() +
      TRUNCATION_NOTICE;
  }
  return { text, symbolCount: resolved, unresolved };
}

/**
 * BOOP-110: how many changed files go to `affected` in one call.
 * 500 paths at ~60 bytes each is ~30 KB of argv, comfortably
 * inside ARG_MAX, and covers all but the most extreme PR.
 */
const AFFECTED_FILES_CAP = 500;

/**
 * codeGraphAffected maps changed files to the test files that
 * exercise them. BOOP-110.
 *
 * Unlike the briefing, this is computed from the PR's own diff —
 * which tests to run genuinely depends on what the PR touched.
 * The blast radius is bounded (the narrator can still run
 * anything in the repo's declared list) and is documented rather
 * than defended against.
 *
 * Returns an empty list when there is no index, no dependents, or
 * the query fails.
 */
export async function codeGraphAffected(
  execFile: ExecFileLike,
  repoDir: string,
  changedFiles: string[],
  opts: { depth?: number; timeoutMs?: number } = {},
): Promise<string[]> {
  if (changedFiles.length === 0) return [];
  const timeoutMs = opts.timeoutMs ?? CODEGRAPH_QUERY_TIMEOUT_MS;
  // Files go in as argv, NOT via `--stdin`. The CLI supports both,
  // but `--stdin` needs a writable pipe and node's `execFile` has
  // no `input` option — a `--stdin` call through this seam reads
  // EOF and returns no tests at all. Verified against v1.6.2:
  // argv form returns the same payload the piped form does.
  //
  // Capped so a 4000-file PR cannot blow past the platform's
  // ARG_MAX; the graph's dependency traversal is transitive anyway,
  // so a truncated tail costs recall on the largest diffs only.
  const files = changedFiles.slice(0, AFFECTED_FILES_CAP);
  // `affected` takes the project via `-p`, and files positionally
  // before the flags.
  const args = ["affected", ...files, "--json"];
  if (opts.depth) args.push("--depth", String(opts.depth));
  let stdout: string | null;
  try {
    const out = await execFile(CODEGRAPH_BIN, withProjectDir(args, repoDir), {
      timeout: timeoutMs,
      maxBuffer: CODEGRAPH_OUTPUT_CAP_BYTES,
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (typeof out?.exitCode === "number" && out.exitCode !== 0) return [];
    stdout = String(out?.stdout ?? "");
  } catch {
    return [];
  }
  const parsed = parseJson(stdout);
  if (!parsed || typeof parsed !== "object") return [];
  const tests = (parsed as Record<string, unknown>).affectedTests;
  if (!Array.isArray(tests)) return [];
  return tests.filter((t): t is string => typeof t === "string" && t.length > 0);
}