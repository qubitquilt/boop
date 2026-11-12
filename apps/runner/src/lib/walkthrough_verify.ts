// BOOP-327: verified context handoff.
//
// Qodo validates every file and line pointer in the context agent's
// walkthrough against the repository before the findings agents
// consume it (competitive landscape §10.2, Q4). A downstream expert
// cannot reason from a pointer that does not resolve, and a
// hallucinated path is the cheapest hallucination to catch.
//
// The walkthrough prompt asks for files + function names. This module
// extracts the file-shaped tokens, checks each against the checkout,
// and drops the bullet lines that cite a path which does not exist.
// Two rules keep it safe:
//
//   1. Fail-open. A verification error (no fs seam, a stat failure, a
//      malformed line) keeps the original walkthrough. Losing shared
//      context is worse than forwarding a suspicious pointer.
//   2. Conservative extraction. Only tokens that look like file paths
//      are checked: backticked tokens with a path separator or a known
//      source extension, plus bare `dir/file.ext` tokens. A function
//      name, an identifier, or prose never reaches the checker.

import path from "node:path";
import type { FsLike } from "../types.ts";

/** Extensions the walkthrough is expected to cite. */
const REFERENCE_EXTENSIONS = [
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "go", "py", "pyi", "rb", "java", "kt", "kts", "scala",
  "rs", "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "fs",
  "php", "swift", "m", "mm", "dart", "lua", "ex", "exs",
  "sql", "graphql", "gql", "proto", "sh", "bash", "zsh",
  "yaml", "yml", "json", "jsonc", "toml", "ini", "cfg",
  "md", "mdx", "txt", "rst", "css", "scss", "sass", "less",
  "html", "htm", "vue", "svelte", "astro",
] as const;

const FILE_EXT_RE = new RegExp(
  `\\.(${REFERENCE_EXTENSIONS.join("|")})$`,
  "i",
);
// A path token: at least one slash, no spaces, no range/diff syntax.
const BARE_PATH_RE = /(?<![\w./])[\w.@+-]+(?:\/[\w.@+-]+)+\.[A-Za-z0-9]+\b/g;
const BACKTICK_RE = /`([^`\n]+)`/g;

/**
 * extractReferenceCandidates returns the likely file paths in a
 * walkthrough, in first-seen order and deduplicated.
 */
export function extractReferenceCandidates(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string, allowFilename = false): void => {
    const token = raw.trim().replace(/^\.\//, "");
    if (!token || token.includes(" ") || token.includes("\0")) return;
    // Ranges, URLs, and line suffixes are not paths.
    if (token.includes("...") || token.includes("://")) return;
    if (token.startsWith("/") || token.startsWith("~/")) return;
    const withoutFragment = token.replace(/[#:]\d+(?:-\d+)?$/, "");
    if (!FILE_EXT_RE.test(withoutFragment)) return;
    // A bare filename is ambiguous (could be prose); require a
    // directory segment unless the token was a backticked filename.
    // Bare (non-backticked) tokens must be paths.
    if (!allowFilename && !withoutFragment.includes("/")) return;
    if (seen.has(withoutFragment)) return;
    seen.add(withoutFragment);
    found.push(withoutFragment);
  };

  for (const match of text.matchAll(BACKTICK_RE)) {
    const token = match[1] ?? "";
    // A backticked token may be a bare filename (`AGENTS.md`).
    if (FILE_EXT_RE.test(token.trim().replace(/[#:]\d+(?:-\d+)?$/, ""))) {
      add(token, true);
    }
  }
  for (const match of text.matchAll(BARE_PATH_RE)) {
    add(match[0]);
  }
  return found;
}

type PathState = "present" | "missing" | "unknown";

async function pathState(
  fs: Pick<FsLike, "readFile"> & Partial<Pick<FsLike, "stat">>,
  repoDir: string,
  rel: string,
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Promise<PathState> {
  // Resolve the root first: a relative BOOP_REPO_DIR would otherwise
  // compare a relative prefix with an absolute target and reject every
  // real file.
  const rootDir = path.resolve(repoDir);
  const abs = path.resolve(rootDir, rel);
  const root = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  // A traversal-shaped reference is definitively not a repo file.
  if (abs !== rootDir && !abs.startsWith(root)) return "missing";
  try {
    if (typeof fs.stat === "function") {
      await fs.stat(abs);
      return "present";
    }
    await fs.readFile(abs, "utf8");
    return "present";
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    // A permission error, EMFILE, or an unexpected stat failure does
    // not prove the file is absent. Keep the pointer (fail-open) and
    // record why the check could not answer.
    log?.("walkthrough", "walkthrough reference check failed open", {
      path: rel,
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return "unknown";
  }
}

export type VerifiedWalkthrough = {
  walkthrough: string;
  /** Paths the walkthrough cited that do not resolve. */
  invalid: string[];
};

/**
 * changedBasenameIndex maps a bare filename to the repo-relative
 * paths that carry it.
 *
 * A walkthrough cites `OptionSummary.module.scss` far more often
 * than the full `lib/components/showroom2/checkout/optionSummary/
 * OptionSummary.module.scss`. The bare name does not resolve at
 * the repo root, so the checker called it missing and dropped the
 * line — losing the model's analysis of a file the PR really does
 * change. On 2026-10-21 that cost 4 of the PR's 14 changed files
 * their walkthrough coverage.
 *
 * The index is the PR's own changed-file set: a bare name that
 * exactly one changed file carries resolves to that file. A name
 * several changed files share stays unresolved — the reference is
 * genuinely ambiguous, and the checker's usual verdict applies.
 */
function changedBasenameIndex(changedPaths: readonly string[] | undefined): Map<string, string[]> {
  const index = new Map<string, string[]>();
  if (!changedPaths || changedPaths.length === 0) return index;
  for (const p of changedPaths) {
    if (typeof p !== "string" || !p.includes("/")) continue;
    const base = p.slice(p.lastIndexOf("/") + 1);
    if (!base) continue;
    const bucket = index.get(base);
    if (bucket) bucket.push(p);
    else index.set(base, [p]);
  }
  return index;
}

/**
 * The changed-file set answers "is this a changed file", not "can I
 * read it". A reference that names a changed file exactly — bare or
 * full path — is real, even when the worktree no longer has it: a
 * removal-shaped PR's walkthrough cites the files it removes, and
 * the file those cite existed in the PR.
 */
function changedExactIndex(changedPaths: readonly string[] | undefined): Set<string> {
  return new Set(changedPaths ?? []);
}

/**
 * verifyWalkthroughReferences drops every line that cites a path which
 * does not exist in the checkout. Never throws; on an unexpected error
 * the original text is returned.
 *
 * `opts.changedPaths` is the PR's changed-file set — the same set
 * `ctx.changedPaths` carries. A bare filename that exactly one of
 * those files carries resolves to it — the model abbreviated the
 * path, and the file is real. `opts.log`, when given, receives one
 * line per dropped reference.
 */
export async function verifyWalkthroughReferences(
  walkthrough: string,
  repoDir: string | null | undefined,
  fs: (Pick<FsLike, "readFile"> & Partial<Pick<FsLike, "stat">>) | null | undefined,
  opts?: {
    log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    changedPaths?: readonly string[];
  },
): Promise<VerifiedWalkthrough> {
  const original: VerifiedWalkthrough = { walkthrough, invalid: [] };
  if (!walkthrough || !repoDir || !fs) return original;
  const { log, changedPaths } = opts ?? {};
  try {
    const candidates = extractReferenceCandidates(walkthrough);
    if (candidates.length === 0) return original;
    const changedBasenames = changedBasenameIndex(changedPaths);
    const changedExact = changedExactIndex(changedPaths);
    const invalid: string[] = [];
    for (const rel of candidates) {
      // A reference that names a changed file exactly is that
      // file, abbreviated or not. It is not missing.
      if (changedExact.has(rel)) continue;
      // A bare filename that exactly one changed file carries is
      // that file, abbreviated. It is not missing.
      if (!rel.includes("/") && changedBasenames.get(rel)?.length === 1) continue;
      if ((await pathState(fs, repoDir, rel, log)) === "missing") invalid.push(rel);
    }
    if (invalid.length === 0) return original;
    const invalidSet = new Set(invalid);
    // Drop a line only when the line itself cites an unresolved path.
    // A substring match would drop a line that cites `docs/README.md`
    // because an unrelated bare `README.md` is invalid.
    const kept = walkthrough
      .split("\n")
      .filter((line) => {
        const refs = extractReferenceCandidates(line);
        return !refs.some((rel) => invalidSet.has(rel));
      })
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    for (const rel of invalid) {
      log?.("walkthrough", "dropped unresolved walkthrough reference", {
        path: rel,
      });
    }
    return { walkthrough: kept, invalid };
  } catch (err) {
    log?.("walkthrough", "reference verification failed open", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return original;
  }
}
