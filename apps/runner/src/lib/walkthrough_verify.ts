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
const BARE_PATH_RE = /(?<![\w./])(?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z0-9]+\b/g;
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
 * verifyWalkthroughReferences drops every line that cites a path which
 * does not exist in the checkout. Never throws; on an unexpected error
 * the original text is returned.
 */
export async function verifyWalkthroughReferences(
  walkthrough: string,
  repoDir: string | null | undefined,
  fs: (Pick<FsLike, "readFile"> & Partial<Pick<FsLike, "stat">>) | null | undefined,
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Promise<VerifiedWalkthrough> {
  const original: VerifiedWalkthrough = { walkthrough, invalid: [] };
  if (!walkthrough || !repoDir || !fs) return original;
  try {
    const candidates = extractReferenceCandidates(walkthrough);
    if (candidates.length === 0) return original;
    const invalid: string[] = [];
    for (const rel of candidates) {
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
