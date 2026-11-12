// Deterministic evidence pack for the findings validator (BOOP-316).
//
// The challenge pass used to judge a finding from its prose plus the
// experts' stream digests. Prose is what the model asserted; the code
// is what the diff actually does. This module extracts bounded,
// deterministic ground truth per finding:
//
//   - the code at the claimed line (a small numbered window),
//   - import context from the finding's own file,
//   - grep-anchored mentions of the identifiers the finding names,
//   - blast-radius dependents (files that reference the module).
//
// Every extraction is best-effort and bounded. A missing repo, a
// deleted file, an unreadable identifier, or a git failure degrades
// that finding to "no pack" — the validator then judges it from
// today's inputs, exactly as before. Nothing here throws into the
// pipeline.
//
// The pack is evidence, not a verdict: the validator still decides.
// It is also language-agnostic on purpose — identifier mining and
// `git grep`, not a Python-only AST — because the runner reviews every
// language in the repository.

import path from "node:path";
import type { Ctx, Deps, Finding } from "../types.ts";
import { readRepoFileText } from "./line_anchor.ts";
import { isSetupManifestPath } from "./setup.ts";
import { stripLeadingChars, stripTrailingChars } from "./strings.ts";

/** Hard cap on one finding's pack. */
export const EVIDENCE_MAX_CHARS = 4_000;
/** Budget shared across the batch, so 40 findings cannot blow up the request. */
export const EVIDENCE_TOTAL_CHARS = 16_000;
/** Identifiers mined from one finding. */
export const EVIDENCE_MAX_IDENTIFIERS = 6;
/** Grep hits kept per identifier. */
export const EVIDENCE_MAX_MENTIONS = 4;
/** Dependent files kept per finding. */
export const EVIDENCE_MAX_DEPENDENTS = 8;
/** Lines shown either side of the claimed line. */
export const EVIDENCE_CONTEXT_RADIUS = 3;
/** One source file read cap; a huge generated file is not evidence. */
export const EVIDENCE_MAX_FILE_BYTES = 512_000;

// Tokens too common to be worth a repository-wide grep. Kept short on
// purpose: the identifier shape filters (CamelCase / snake_case /
// backticked) do most of the work.
const STOPWORDS = new Set([
  "the", "this", "that", "with", "from", "into", "when", "then",
  "code", "line", "file", "files", "test", "tests", "case", "cases",
  "true", "false", "null", "undefined", "return", "function", "const",
  "class", "type", "import", "await", "async", "value", "values",
  "error", "errors", "string", "number", "object", "array", "should",
]);

type EvidenceDeps = Pick<Deps, "fs" | "execFile" | "log"> & {
  paths?: Deps["paths"];
};

/** One finding's extracted ground truth, before budgeting. */
export type FindingEvidence = {
  id: string;
  text: string;
};

/**
 * Build the pack for every finding that has a usable path and line.
 * Returns a map keyed by finding id. Findings without an anchor, or
 * whose extraction failed, are absent — absence is the degrade path.
 */
export async function buildEvidencePack(
  findings: Finding[],
  _ctx: Ctx,
  deps: EvidenceDeps,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!Array.isArray(findings) || findings.length === 0) return out;
  const repoDir = deps.paths?.repoDir;
  if (!repoDir || typeof deps.fs?.readFile !== "function") return out;

  // The batch budget is a hard cap. Each finding gets a share of what
  // is left, so 40 findings cost at most EVIDENCE_TOTAL_CHARS total;
  // an earlier short pack leaves more for the rest. The per-finding
  // cap wins when the share is larger.
  let remaining = EVIDENCE_TOTAL_CHARS;
  const eligible = findings.filter(
    (f) =>
      f?.id &&
      typeof f.path === "string" &&
      f.path !== "" &&
      Number.isInteger(f.line) &&
      (f.line ?? 0) > 0,
  );
  for (let i = 0; i < eligible.length; i++) {
    const f = eligible[i] as Finding;
    const remainingFindings = eligible.length - i;
    // `remaining` is a character budget; the divisor is a finding count.
    const share = Math.min(
      EVIDENCE_MAX_CHARS,
      Math.max(0, Math.floor(remaining / Math.max(1, remainingFindings))),
    );
    if (share === 0) {
      // The budget is spent. Absence is the documented degrade path;
      // emitting a zero-length pack would be worse than none.
      deps.log?.("evidence", "batch budget exhausted; remaining findings have no pack", {
        skipped: remainingFindings,
      });
      break;
    }
    try {
      const text = await evidenceForFinding(f, repoDir, deps, share);
      if (text.trim()) {
        out.set(f.id, text);
        remaining = Math.max(0, remaining - text.length);
      }
    } catch (err) {
      // One unreadable finding must not erase the others' packs.
      deps.log?.("evidence", "extraction failed; validator runs without a pack", {
        id: f.id,
        path: f.path,
        err: String(err instanceof Error ? err.message : err),
      });
    }
  }
  return out;
}

async function evidenceForFinding(
  f: Finding,
  repoDir: string,
  deps: EvidenceDeps,
  maxChars: number,
): Promise<string> {
  const filePath = f.path as string;
  const line = f.line as number;
  // The evidence pack is served to the validator, so it must honour the
  // same read denylist the LLM's read_file tool does (setup manifest,
  // structural index state). A denied finding gets no code window, and the
  // grep sections filter denied files out too: a hit prints the matched
  // line's text, which would otherwise carry the denied content.
  const denied = isSetupManifestPath(path.resolve(repoDir, filePath), repoDir);
  const source = denied ? null : await readRepoFileText(deps.fs, repoDir, filePath);
  const sections: string[] = [];

  if (denied) {
    sections.push(
      `code at ${filePath}:${line}\n(file is on the read deny list; code window omitted)`,
    );
  } else if (source == null) {
    sections.push(`code at ${filePath}:${line}\n(file could not be read at HEAD)`);
  } else {
    if (source.length > EVIDENCE_MAX_FILE_BYTES) {
      sections.push(
        `code at ${filePath}:${line}\n(file exceeds ${EVIDENCE_MAX_FILE_BYTES} bytes; code window omitted)`,
      );
    } else {
      sections.push(codeWindow(source, filePath, line));
    }
    const imports = importContext(source);
    if (imports) sections.push(`imports in ${filePath}\n${imports}`);
  }

  // Degrade markers are warnings, not body: they are composed FIRST so
  // clamp truncates evidence before it truncates the honesty signal.
  const warnings: string[] = [];
  const identifiers = extractIdentifiers(f.title, f.body);
  for (const ident of identifiers) {
    const mentions = await grepMentions(repoDir, ident, filePath, deps);
    if (mentions.incomplete) {
      // A timeout or maxBuffer overflow is not "this identifier has no
      // mentions". Mark it so the validator cannot read a degraded grep
      // as a proved absence.
      warnings.push(
        `mentions of \`${ident}\`\n(grep failed; treat as unknown, not absent)`,
      );
    } else if (mentions.lines.length > 0) {
      sections.push(`mentions of \`${ident}\`\n${mentions.lines.join("\n")}`);
    }
  }

  const dependents = await findDependents(repoDir, filePath, deps);
  if (dependents.files.length > 0) {
    sections.push(`dependents of ${filePath}\n${dependents.files.join("\n")}`);
  }
  if (dependents.incomplete) {
    // A partial hit list is still incomplete, and a fully failed search
    // keeps its owner header so the marker is not orphaned.
    warnings.push(
      dependents.files.length > 0
        ? "(dependent search incomplete; treat as unknown, not exhaustive)"
        : `dependents of ${filePath}\n(dependent search failed; treat as unknown, not absent)`,
    );
  }

  return clamp([...warnings, ...sections].join("\n\n"), maxChars);
}

function codeWindow(source: string, filePath: string, line: number): string {
  const lines = source.split("\n");
  if (line > lines.length) {
    return `code at ${filePath}:${line}\n(claimed line is past the file's ${lines.length} lines)`;
  }
  const start = Math.max(1, line - EVIDENCE_CONTEXT_RADIUS);
  const end = Math.min(lines.length, line + EVIDENCE_CONTEXT_RADIUS);
  const out: string[] = [`code at ${filePath}:${line}`];
  for (let n = start; n <= end; n++) {
    const marker = n === line ? ">" : " ";
    out.push(`${marker} ${String(n).padStart(5, " ")} | ${lines[n - 1] ?? ""}`);
  }
  return out.join("\n");
}

// Import-ish lines near the top of the file. Language-agnostic: the
// regex covers JS/TS, Python, Go, Rust, Java/Kotlin, C/C++, Ruby, and
// shell `source`. A file with no imports contributes nothing.
function importContext(source: string): string {
  const out: string[] = [];
  const lines = source.split("\n").slice(0, 80);
  for (const raw of lines) {
    if (/^\s*(import\b|from\s+\S+\s+import\b|require\s*\(|use\s+|using\s+|#include\b|package\s+\w|source\s+)/.test(raw)) {
      out.push(raw.trim().slice(0, 200));
      if (out.length >= 8) break;
    }
  }
  return out.join("\n");
}

/**
 * Mine identifiers worth grepping from the finding's title and body.
 *
 * Backticked spans win because the model marks code that way. When a
 * finding has none, CamelCase and snake_case tokens are the next best
 * signal. Plain lowercase words are ignored: grepping `handler` finds
 * every file and proves nothing.
 */
export function extractIdentifiers(
  title: string | undefined,
  body: string | undefined,
): string[] {
  const text = `${title ?? ""}\n${body ?? ""}`;
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const token = stripTrailingChars(
      stripLeadingChars(raw.trim(), "`'\"([{"),
      "`'\")\]},.;:",
    );
    if (!token || token.length < 3 || token.length > 80) return;
    if (!/^[A-Za-z_$][A-Za-z0-9_$.:>-]*$/.test(token)) return;
    const head = token.split(/[.:(]/)[0] ?? "";
    const key = head.toLowerCase();
    if (!head || STOPWORDS.has(key) || seen.has(key)) return;
    seen.add(key);
    out.push(head);
  };

  for (const m of text.matchAll(/`([^`\n]{2,80})`/g)) {
    const span = m[1] ?? "";
    const token = span.match(/[A-Za-z_$][A-Za-z0-9_$]*/);
    if (token) add(token[0]);
    if (out.length >= EVIDENCE_MAX_IDENTIFIERS) return out;
  }

  for (const m of text.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]{2,}\b/g)) {
    const token = m[0];
    const interesting =
      /[a-z][A-Z]/.test(token) || token.includes("_") || /\d$/.test(token);
    if (interesting) add(token);
    if (out.length >= EVIDENCE_MAX_IDENTIFIERS) return out;
  }
  return out;
}

type Mentions = { lines: string[]; incomplete: boolean };
type Dependents = { files: string[]; incomplete: boolean };
type GrepRow = { file: string; line: string; text: string };
type GrepResult = { rows: GrepRow[]; incomplete: boolean };

// `git grep` exits 1 when it simply finds nothing. That is a real zero,
// not a degraded extraction; anything else (timeout, maxBuffer, spawn
// failure) is unknown and must say so.
function isNoMatch(err: unknown): boolean {
  const code = (err as { code?: number | string } | null)?.code;
  return code === 1 || code === "1";
}

// A grep hit in a denied file would print that file's matched line, so
// the filter applies to every file the search returns, not only to the
// finding's own path.
function isDeniedFile(repoDir: string, file: string): boolean {
  if (!file) return false;
  return isSetupManifestPath(path.resolve(repoDir, file), repoDir);
}

// runGrep is the single grep call and visibility filter shared by the
// mention and dependent sections. A future change to the git argv, the
// line parser, or the deny filter lands once, not twice.
async function runGrep(
  repoDir: string,
  needle: string,
  deps: EvidenceDeps,
): Promise<GrepResult> {
  if (typeof deps.execFile !== "function") {
    return { rows: [], incomplete: true };
  }
  try {
    const { stdout } = await deps.execFile(
      "git",
      ["grep", "-n", "-F", "-e", needle],
      { cwd: repoDir, maxBuffer: 256_000, timeout: 10_000 },
    );
    const rows: GrepRow[] = [];
    for (const raw of String(stdout ?? "").split("\n")) {
      if (!raw.trim()) continue;
      const parsed = /^([^:]+):(\d+):(.*)$/.exec(raw);
      if (!parsed) continue;
      const file = parsed[1] ?? "";
      if (!file || isDeniedFile(repoDir, file)) continue;
      rows.push({ file, line: parsed[2] ?? "", text: parsed[3] ?? "" });
    }
    return { rows, incomplete: false };
  } catch (err) {
    return { rows: [], incomplete: !isNoMatch(err) };
  }
}

// grepMentions finds the identifier's uses, skipping the finding's own
// file (the code window already covers it).
async function grepMentions(
  repoDir: string,
  ident: string,
  ownPath: string,
  deps: EvidenceDeps,
): Promise<Mentions> {
  const result = await runGrep(repoDir, ident, deps);
  const lines: string[] = [];
  for (const row of result.rows) {
    if (row.file === ownPath) continue;
    lines.push(`${row.file}:${row.line}: ${row.text.trim().slice(0, 200)}`);
    if (lines.length >= EVIDENCE_MAX_MENTIONS) break;
  }
  return { lines, incomplete: result.incomplete };
}

// findDependents answers "what reaches this file?" without an AST: the
// basename with its extension is what a relative import names, and the
// full path without its extension is what a package-style import names.
// The bare stem is deliberately NOT a candidate: a common English word
// (`evidence`, `handler`) matches half the repo and buries the real
// importer. Hits are ranked so an import-looking line leads the list.
async function findDependents(
  repoDir: string,
  filePath: string,
  deps: EvidenceDeps,
): Promise<Dependents> {
  const basename = path.basename(filePath);
  const withoutExt = filePath.replace(/\.[A-Za-z0-9]+$/, "");
  const candidates = [basename];
  // A root-level file's withoutExt is its bare stem (`foo` for `foo.ts`),
  // which is exactly the noise candidate this function avoids. Only a
  // path-shaped withoutExt (`src/foo`) is worth searching.
  if (withoutExt !== basename && withoutExt.includes("/")) {
    candidates.push(withoutExt);
  }
  const ranked = new Map<string, boolean>();
  let incomplete = false;
  for (const needle of candidates) {
    const result = await runGrep(repoDir, needle, deps);
    if (result.incomplete) incomplete = true;
    for (const row of result.rows) {
      if (row.file === filePath) continue;
      const importLike = IMPORT_LINE.test(row.text);
      ranked.set(row.file, (ranked.get(row.file) ?? false) || importLike);
    }
  }
  const files = [...ranked.entries()]
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, EVIDENCE_MAX_DEPENDENTS)
    .map(([file]) => file);
  return { files, incomplete };
}

const IMPORT_LINE =
  /(^\s*(import|from|require|use|using|#include|package)\b)|(\bfrom\s+['"])|(require\s*\()/i;

function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  const suffix = "\n… (evidence truncated)";
  return `${text.slice(0, Math.max(0, max - suffix.length)).trimEnd()}${suffix}`;
}
