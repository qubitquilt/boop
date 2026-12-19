// Tokenade CLI transport: the one place the runner spawns the binary.
//
// Every call uses an explicit environment allowlist, never the runner's
// process environment: the Job holds OPENROUTER_API_KEY, the GitHub
// token mount and the dashboard token, and a third-party binary has no
// business reading them.

import type { ExecFileLike } from "../types.ts";

/** The binary name, on PATH from the runner image. */
export const TOKENADE_BIN = "tokenade";

/** Index build ceiling. Sized to the review Job's own deadline budget. */
export const TOKENADE_INDEX_TIMEOUT_MS = 5 * 60 * 1000;

/** Query ceiling. A warmed query is well under a second. */
export const TOKENADE_QUERY_TIMEOUT_MS = 20_000;

/** Output cap for one CLI call: bounded, and larger than the briefing cap. */
export const TOKENADE_OUTPUT_CAP_BYTES = 1_000_000;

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

/**
 * BOOP-551: point the tokenade index at this review's own
 * directory.
 *
 * The image pins these paths under `/work/.tokenade`, which is the
 * shared volume every review of a repository mounts. Two reviews
 * building their structural index at the same time would write
 * the same five SQLite databases and then read each other's
 * half-written index. The runner calls this once, before the first
 * index build, so the index belongs to one review.
 *
 * The paths are absolute and the CLI reads them from the
 * environment, so the override is complete: nothing is left
 * pointing at the shared volume.
 */
export function useTokenadeDir(dir: string): void {
  process.env.TOKENADE_CONFIG_DIR = dir;
  process.env.TOKENADE_INDEX_DB = `${dir}/index.db`;
  process.env.TOKENADE_SEMANTIC_DB = `${dir}/semantic.db`;
  process.env.TOKENADE_DEDUP_DB = `${dir}/dedup.db`;
  process.env.TOKENADE_FOLD_STORE_DB = `${dir}/fold_store.db`;
  process.env.TOKENADE_FILE_SEARCH_DB = `${dir}/file_search.db`;
  process.env.TOKENADE_STASH_DIR = `${dir}/stash`;
}

/**
 * runTokenade is the single exec seam. Returns stdout, or null on any
 * failure: non-zero exit, spawn error, timeout.
 */
export async function runTokenade(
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