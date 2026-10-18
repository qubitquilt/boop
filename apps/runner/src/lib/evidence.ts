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

  // Equal share of the batch budget, with a floor so a many-finding
  // run still gives each finding something. The per-finding cap wins
  // when the share is larger.
  const share = Math.max(
    600,
    Math.min(
      EVIDENCE_MAX_CHARS,
      Math.floor(EVIDENCE_TOTAL_CHARS / Math.max(1, findings.length)),
    ),
  );

  for (const f of findings) {
    if (!f?.id) continue;
    if (typeof f.path !== "string" || f.path === "") continue;
    if (!Number.isInteger(f.line) || (f.line ?? 0) <= 0) continue;
    try {
      const text = await evidenceForFinding(f, repoDir, deps, share);
      if (text.trim()) out.set(f.id, text);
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
  const source = await readRepoFileText(deps.fs, repoDir, filePath);
  const sections: string[] = [];

  if (source == null) {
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

  const identifiers = extractIdentifiers(f.title, f.body);
  for (const ident of identifiers) {
    const mentions = await grepMentions(repoDir, ident, filePath, deps);
    if (mentions.length > 0) {
      sections.push(`mentions of \`${ident}\`\n${mentions.join("\n")}`);
    }
  }

  const dependents = await findDependents(repoDir, filePath, deps);
  if (dependents.length > 0) {
    sections.push(`dependents of ${filePath}\n${dependents.join("\n")}`);
  }

  return clamp(sections.join("\n\n"), maxChars);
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
    const token = raw.trim().replace(/^[`'"([{]+|[`'")\]},.;:]+$/g, "");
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

// grepMentions finds the identifier's uses, skipping the finding's own
// file (the code window already covers it). `git grep` exits 1 on no
// match, which the exec wrapper surfaces as a rejection — a no-match
// is not an error worth logging at warn level.
async function grepMentions(
  repoDir: string,
  ident: string,
  ownPath: string,
  deps: EvidenceDeps,
): Promise<string[]> {
  if (typeof deps.execFile !== "function") return [];
  try {
    const { stdout } = await deps.execFile(
      "git",
      ["grep", "-n", "-F", "-e", ident],
      { cwd: repoDir, maxBuffer: 256_000, timeout: 10_000 },
    );
    const out: string[] = [];
    for (const raw of String(stdout ?? "").split("\n")) {
      if (!raw.trim()) continue;
      const parsed = /^([^:]+):(\d+):(.*)$/.exec(raw);
      if (!parsed) continue;
      const file = parsed[1] ?? "";
      if (!file || file === ownPath) continue;
      out.push(`${file}:${parsed[2]}: ${(parsed[3] ?? "").trim().slice(0, 200)}`);
      if (out.length >= EVIDENCE_MAX_MENTIONS) break;
    }
    return out;
  } catch {
    return [];
  }
}

// findDependents answers "what reaches this file?" without an AST: the
// import path (extension stripped) first, then the stem. Both are
// capped and best-effort; a common stem produces noise, so the stem is
// only tried when it is long enough to be discriminating.
async function findDependents(
  repoDir: string,
  filePath: string,
  deps: EvidenceDeps,
): Promise<string[]> {
  if (typeof deps.execFile !== "function") return [];
  const withoutExt = filePath.replace(/\.[A-Za-z0-9]+$/, "");
  const stem = path.basename(withoutExt);
  const candidates = [withoutExt];
  if (stem.length >= 4 && stem !== withoutExt) candidates.push(stem);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const needle of candidates) {
    try {
      const { stdout } = await deps.execFile(
        "git",
        ["grep", "-l", "-F", "-e", needle],
        { cwd: repoDir, maxBuffer: 256_000, timeout: 10_000 },
      );
      for (const raw of String(stdout ?? "").split("\n")) {
        const file = raw.trim();
        if (!file || file === filePath || seen.has(file)) continue;
        seen.add(file);
        out.push(file);
        if (out.length >= EVIDENCE_MAX_DEPENDENTS) return out;
      }
    } catch {
      // no match for this candidate; try the next
    }
  }
  return out;
}

function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  const suffix = "\n… (evidence truncated)";
  return `${text.slice(0, Math.max(0, max - suffix.length)).trimEnd()}${suffix}`;
}
