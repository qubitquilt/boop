// Measuring a diff range in a staged clone.
//
// The local review's whole correctness rests on one measurement:
// does `<base>...<head>` resolve, and how many files does it
// touch? A range that does not resolve is not a small problem.
// The runner falls back to a two-dot range, and a two-dot range
// compares TREES — so the scope silently widens to everything that
// differs between the two tips. On 2026-10-21 a 14-file PR was
// reviewed as 10,801 files that way, and the run reported success.
//
// The measurement lives in its own module so it can be tested
// against a real git fixture, the same way `selection_collect.ts`
// keeps the selector's collector testable.

import type { ExecFileLike } from "../src/types.ts";

export type RangeMeasurement = {
  /**
   * The merge base the range resolves to. Empty when the store
   * cannot resolve one — a shallow or diverged history. An empty
   * result is never a success: it means the range would widen.
   */
  mergeBase: string;
  /** How many files the range touches. */
  changedFiles: number;
};

// The file list of a range can be long — a monorepo PR runs to
// thousands of paths. 32 MB is far above any real range and far
// below a buffer that would swallow a pathological one.
const RANGE_OUTPUT_CAP = 32 << 20;

/**
 * readRange measures a diff range: the merge base it resolves to
 * and the number of files it touches.
 *
 * The file count is taken with `--no-renames` because that is the
 * view the file selector works from. It counts a renamed file
 * twice (delete + add) where GitHub counts it once, which is why
 * the scope gate's tolerance is 2x rather than 1x.
 */
export async function readRange(
  execFile: ExecFileLike,
  cwd: string,
  baseRef: string,
  headSha: string,
): Promise<RangeMeasurement> {
  const range = `${baseRef}...${headSha}`;
  let mergeBase = "";
  try {
    const { stdout } = await execFile("git", ["merge-base", baseRef, headSha], {
      cwd,
    });
    mergeBase = stdout.trim();
  } catch {
    // No merge base. The caller decides what to do about it.
  }
  let changedFiles = 0;
  try {
    const { stdout } = await execFile(
      "git",
      ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", range],
      { cwd, maxBuffer: RANGE_OUTPUT_CAP },
    );
    changedFiles = stdout.split("\n").filter((s) => s.trim()).length;
  } catch {
    // The range does not resolve. changedFiles stays 0, and a zero
    // alongside an empty merge base is a failure, not "this PR
    // changes nothing".
  }
  return { mergeBase, changedFiles };
}
