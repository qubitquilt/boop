// Deterministic static-analysis pass (BOOP-363).
//
// Runs the repository's own TypeScript and lint toolchain
// (tsc --noEmit, eslint, oxlint) against the changed files
// and parses the output into findings that join the findings
// list before the narrate stage.
//
// The pass is:
//   - classifier-free: no LLM call, no skill catalog
//   - budget-bounded: file + time caps so it cannot blow the
//     Job's activeDeadlineSeconds
//   - fail-soft: a missing or failing toolchain is a silent
//     no-op, never a run failure
//   - scoped: runs on changed files only (ctx.scope.changedFiles,
//     resolved by the scope sub-stage per BOOP-358)
//
// This is a mechanical sub-stage per ADR-RETRO-C-02. It is NOT
// an LLM lens and requires no skill_index.gen.ts or
// skillvolumes_gen.go regeneration.

import type { Ctx, Deps, Finding, State } from "../types.ts";

// --- output caps and budgets -------------------------------------------

/** Maximum lines of output per tool before truncation. */
const OUTPUT_LINE_CAP = 500;

/** Maximum time (ms) for a single tool invocation. */
const TOOL_TIMEOUT_MS = 30_000;

/** Maximum files passed to one invocation. TypeScript's --noEmit is
 *  the slowest; 20 files keeps this well inside the Job budget. */
const FILES_PER_INVOCATION = 20;

/** Split an array into chunks of at most `size` elements. */
function chunk<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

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
    return {
      exitCode: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout ?? ""),
      stderr: String(err?.stderr ?? ""),
    };
  }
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
  /** Total findings emitted. */
  findings: number;
};

type RawToolOutput = {
  tool: "tsc" | "eslint" | "oxlint";
  stdout: string;
  stderr: string;
  exitCode: number;
};

// --- output parsers ----------------------------------------------------

// tsc emits lines like:
//   src/foo.ts(10,5): error TS2345: Argument of type 'string' is not assignable to type 'number'.
//   src/bar.ts: error TS6133: 'unused' is declared but never used.
const TSC_LINE_RE =
  /^(.+?)\((\d+)(?:,(\d+))?\):\s+(error|warning)\s+TS(\d+):\s+(.+)$/gm;

function parseTsc(stdout: string): Finding[] {
  const findings: Finding[] = [];
  let m: RegExpExecArray | null;
  TSC_LINE_RE.lastIndex = 0;
  while ((m = TSC_LINE_RE.exec(stdout)) !== null) {
    const [, path, lineStr, , severity, code, body] = m;
    const line = parseInt(lineStr ?? "", 10);
    // A group the match cannot have filled (noUncheckedIndexedAccess
    // types every capture as `string | undefined`) is skipped: a
    // malformed line is not a finding.
    if (!path || !severity || !code || !body || !Number.isInteger(line) || line <= 0) {
      continue;
    }
    findings.push({
      id: `static-tsc-${path}:${line}`,
      expert: "static-analysis",
      severity: severity === "error" ? "blocking" : "optional",
      title: `TypeScript ${code}: ${body.trim()}`,
      body: `\`tsc --noEmit\` reported: \`${path}:${line}: ${body.trim()}\``,
      path,
      line,
    });
  }
  return findings;
}

// eslint --format compact emits one line per finding:
//   /work/repo/src/foo.ts: line 10, col 5, Error - Argument of type 'string' is not assignable to type 'number' (@typescript-eslint/assignable)
// Severity is capitalized. The trailing `(rule)` is omitted on a fatal
// parse error. The trailing summary ("1 problem") does not match the
// shape and is ignored.
const ESLINT_COMPACT_RE =
  /^(.+?): line (\d+), col (\d+), (Error|Warning) - (.+?)(?: \(([\w@/-]+)\))?$/gm;

function parseEslint(stdout: string): Finding[] {
  const findings: Finding[] = [];
  let m: RegExpExecArray | null;
  ESLINT_COMPACT_RE.lastIndex = 0;
  while ((m = ESLINT_COMPACT_RE.exec(stdout)) !== null) {
    const [, path, lineStr, colStr, severity, message, rule] = m;
    const line = parseInt(lineStr ?? "", 10);
    if (!path || !severity || !message || !Number.isInteger(line) || line <= 0) continue;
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

function parseOxlint(stdout: string): Finding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // Not JSON — fall back to the eslint compact parser, which
    // oxlint's eslint-style text output resembles.
    return parseEslint(stdout);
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
    findings.push({
      id: `static-oxlint-${path}:${line}:${rule ?? "unknown"}`,
      expert: "static-analysis",
      severity: issue.severity === "error" ? "blocking" : "optional",
      title: `oxlint${rule ? ` (${rule})` : ""}: ${(issue.message ?? "").trim()}`,
      body: `\`oxlint\` reported at \`${path}:${line}:${typeof column === "number" ? column : "?"}\`:\n${(issue.message ?? "").trim()}${rule ? `\nRule: \`${rule}\`` : ""}`,
      path,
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
    return { ran: false, exits: {}, findings: 0 };
  }

  // Use the resolved scope's changed files (BOOP-358), or fall back
  // to ctx.changedPaths. Both are set by the scope sub-stage before
  // this stage runs.
  const changedFiles: readonly string[] =
    ctx.scope?.changedFiles ?? ctx.changedPaths ?? [];
  if (changedFiles.length === 0) {
    return { ran: false, exits: {}, findings: 0 };
  }

  const execFile = deps.execFile;
  if (typeof execFile !== "function") {
    return { ran: false, exits: {}, findings: 0 };
  }

  const presence = await detectToolchain(repoDir, execFile);
  if (!presence.tsc && !presence.eslint && !presence.oxlint) {
    deps.log?.("static-analysis", "no toolchain detected; skipping");
    return { ran: false, exits: {}, findings: 0 };
  }

  deps.log?.("static-analysis", "toolchain present", {
    tsc: presence.tsc,
    eslint: presence.eslint,
    oxlint: presence.oxlint,
    files: changedFiles.length,
  });

  // Build the file list to pass. Filter to TypeScript / JavaScript files
  // for tsc, and to the toolchain-relevant extensions for eslint/oxlint.
  const JS_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
  const tscFiles = changedFiles.filter((f) => JS_RE.test(f));
  const lintFiles = changedFiles; // eslint and oxlint handle non-TS files too

  const runs: Array<() => Promise<RawToolOutput | null>> = [];

  if (presence.tsc && tscFiles.length > 0) {
    const f = tscFiles;
    runs.push(async () => ({
      tool: "tsc" as const,
      // --pretty false keeps the output to the one-line-per-error
      // shape the parser matches, even if a future TTY default
      // changes under us.
      ...(await runExec(execFile, "npx", ["tsc", "--noEmit", "--pretty", "false", ...f], {
        cwd: repoDir,
        timeout: TOOL_TIMEOUT_MS,
        maxBuffer: OUTPUT_LINE_CAP * 200,
      })),
    }));
  }

  if (presence.eslint && lintFiles.length > 0) {
    const chunks = chunk(lintFiles, FILES_PER_INVOCATION);
    for (const batch of chunks) {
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
    const chunks = chunk(lintFiles, FILES_PER_INVOCATION);
    for (const batch of chunks) {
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

  const outputs = await Promise.all(runs.map((r) => r()));
  const collected = outputs.filter((r): r is RawToolOutput => r !== null);

  const exits: StaticAnalysisReport["exits"] = {};
  const allFindings: Finding[] = [];

  for (const out of collected) {
    exits[out.tool] = out.exitCode;
    const parsed =
      out.tool === "tsc"
        ? parseTsc(out.stdout)
        : out.tool === "eslint"
          ? parseEslint(out.stdout)
          : parseOxlint(out.stdout);
    allFindings.push(...parsed);
  }

  // Budget cap: if we somehow collected more than 200 findings, trim
  // the excess and log the cap.
  const MAX_FINDINGS = 200;
  const capped = allFindings.slice(0, MAX_FINDINGS);
  if (allFindings.length > MAX_FINDINGS) {
    deps.log?.("static-analysis", "finding cap exceeded; truncating", {
      total: allFindings.length,
      kept: MAX_FINDINGS,
    });
  }

  state.findings = [...(state.findings ?? []), ...capped];

  deps.log?.("static-analysis", "pass complete", {
    ran: true,
    exits,
    findings: capped.length,
  });

  return { ran: true, exits, findings: capped.length };
}

/** Shared chunk helper — exported for the test seam. */
export function chunkFiles<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}
