// BOOP-323: codegraph co-change context.
//
// CodeRabbit's Codegraph includes files that historically change
// together, mined from commit history (competitive landscape §9.2,
// C4). That is a cheap cross-file signal beyond static imports: a
// change to a parser often lands with its golden fixtures, its schema,
// and its snapshot even when no import edge connects them.
//
// BoopPr's `.codegraph` index records structure, not history. Mining
// co-change does not need the graph binary: one bounded `git log
// --name-only` over recent non-merge commits is enough. The result is
// deliberately small:
//
//   - only files that co-occur with a changed file at least twice,
//   - never a file already in the diff (it is already in scope),
//   - never a generated file (the selector already drops most),
//   - at most COCHANGE_LIMIT edges in total.
//
// The signal is advisory. It rides the code-graph prompt block as
// "where else to look"; it never adds a finding or widens selection.

import type { ExecFileLike } from "../types.ts";
import { isGeneratedPath } from "./reading_coverage.ts";

/** How many commits to inspect. Big enough to find rhythm, small
 *  enough to keep the stage cheap on a large repo. */
export const COCHANGE_HISTORY_COMMITS = 300;
/** A pair must co-occur at least this often. One coincidence is noise. */
export const COCHANGE_MIN_COUNT = 2;
/** Total edges surfaced to the prompt. */
export const COCHANGE_LIMIT = 5;
/** Whole-call stdout/stderr cap for the one bounded `git log`. */
const COCHANGE_MAX_BUFFER = 16 * 1024 * 1024;
const COMMIT_SENTINEL = "__BOOP_COMMIT__";

export type CoChangeNeighbor = {
  /** The file that historically changes with this PR's files. */
  path: string;
  /** Inspected commits that contained both this file and a changed file. */
  coOccurrences: number;
};

/**
 * parseGitLogNameOnly turns `git log --pretty=format:__BOOP_COMMIT__
 * --name-only` output into one path set per commit.
 */
export function parseGitLogNameOnly(stdout: string): string[][] {
  const commits: string[][] = [];
  let current: string[] | null = null;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (line === COMMIT_SENTINEL) {
      if (current && current.length > 0) commits.push(current);
      current = [];
      continue;
    }
    if (!line) continue;
    if (!current) current = [];
    current.push(line);
  }
  if (current && current.length > 0) commits.push(current);
  return commits;
}

/**
 * computeCoChangeEdges scores every non-changed path by how many commit sets
 * contain it alongside at least one changed path.
 */
export function computeCoChangeEdges(
  changedFiles: readonly string[],
  commitPathSets: readonly (readonly string[])[],
  opts: { limit?: number; minCount?: number } = {},
): CoChangeNeighbor[] {
  const limit = opts.limit ?? COCHANGE_LIMIT;
  const minCount = opts.minCount ?? COCHANGE_MIN_COUNT;
  const changed = new Set(changedFiles);
  if (changed.size === 0) return [];
  const counts = new Map<string, number>();
  for (const commit of commitPathSets) {
    // A commit that touches none of this PR's files says nothing
    // about the PR's co-change neighbourhood.
    let touchesChanged = false;
    for (const p of commit) {
      if (changed.has(p)) {
        touchesChanged = true;
        break;
      }
    }
    if (!touchesChanged) continue;
    const seen = new Set<string>();
    for (const p of commit) {
      if (changed.has(p) || seen.has(p)) continue;
      seen.add(p);
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([p, count]) => count >= minCount && !isGeneratedPath(p))
    .map(([path, coOccurrences]) => ({ path, coOccurrences }))
    .sort(
      (a, b) =>
        b.coOccurrences - a.coOccurrences || a.path.localeCompare(b.path),
    )
    .slice(0, limit);
}

/**
 * collectCoChange runs the bounded git log and returns the edges.
 * Never throws: a shallow clone, a missing binary, or malformed
 * output yields [].
 */
export async function collectCoChange(
  execFile: ExecFileLike,
  repoDir: string,
  changedFiles: readonly string[],
  opts: {
    limit?: number;
    minCount?: number;
    historyCommits?: number;
    log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  } = {},
): Promise<CoChangeNeighbor[]> {
  if (changedFiles.length === 0) return [];
  try {
    const out = await execFile(
      "git",
      [
        "-c",
        "core.quotePath=false",
        "log",
        "--no-merges",
        `--pretty=format:${COMMIT_SENTINEL}`,
        "--name-only",
        "-n",
        String(opts.historyCommits ?? COCHANGE_HISTORY_COMMITS),
      ],
      { cwd: repoDir, timeout: 20_000, maxBuffer: COCHANGE_MAX_BUFFER },
    );
    if (typeof out?.exitCode === "number" && out.exitCode !== 0) {
      opts.log?.("code-graph", "co-change history read failed; skipping", {
        exitCode: out.exitCode,
        stderr: String(out.stderr ?? "").slice(0, 200),
      });
      return [];
    }
    return computeCoChangeEdges(
      changedFiles,
      parseGitLogNameOnly(String(out?.stdout ?? "")),
      opts,
    );
  } catch (err) {
    opts.log?.("code-graph", "co-change history read threw; skipping", {
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return [];
  }
}

/**
 * renderCoChangeBlock renders the bounded prompt block. Empty when no
 * edge cleared the threshold.
 */
export function renderCoChangeBlock(edges: readonly CoChangeNeighbor[]): string {
  if (edges.length === 0) return "";
  return [
    "## Co-change context (mined from commit history)",
    "",
    "These files historically change with files in this PR. They are",
    "pointers for where else to look, not findings:",
    "",
    ...edges.map(
      (e) => `- \`${e.path}\` — changed together in ${e.coOccurrences} commits`,
    ),
    "",
  ].join("\n");
}
