// BOOP-297: the selection collector — deciding which of the PR's
// changed files get reviewed.
//
// BOOP-358: the collector no longer derives a range. The scope
// (`diff_scope.ts`) owns the changed-file set, and the collector keeps
// its one job: reading the diff's metadata so the pure selector can
// decide which of those files to review.
//
// The file list therefore comes from the scope, not from the metadata
// read. That is the point of the split: two owners for one file set
// is how the retro's 8,900-of-10,145-files scope happened.
//
// The metadata read (`--numstat` for the line counts, `--name-status`
// for add/delete) is best-effort. When it fails the scope's files are
// still reviewed — an unknown size is not a large file, and an
// unknown status is not a deleted one. Doubt reviews MORE, never
// less. `--no-renames` keeps the metadata shape the parser expects:
// a rename is a delete plus an add, not one row with two paths.

import type { ExecFileLike, FsLike, LogFn } from "../types.ts";
import type { DiffScope } from "./diff_scope.ts";
import { selectFiles, type SelectionInput, type SelectionResult } from "./selection.ts";
import { loadReviewRules } from "./selection_rules.ts";

const SELECTION_OUTPUT_CAP = 8 * 1024 * 1024;

function parseNumstat(
  stdout: string,
): Map<string, { added: number; deleted: number; binary: boolean }> {
  const map = new Map<string, { added: number; deleted: number; binary: boolean }>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const addedRaw = parts[0]!;
    const deletedRaw = parts[1]!;
    const p = parts.slice(2).join("\t");
    const binary = addedRaw === "-" || deletedRaw === "-";
    map.set(p, {
      added: binary ? 0 : Number.parseInt(addedRaw, 10) || 0,
      deleted: binary ? 0 : Number.parseInt(deletedRaw, 10) || 0,
      binary,
    });
  }
  return map;
}

function parseNameStatus(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const status = line.slice(0, tab).trim();
    const p = line.slice(tab + 1).trim();
    if (p) map.set(p, status);
  }
  return map;
}

export type CollectedDiff = {
  /** The scope's range — the range the metadata was read over. */
  range: string;
  /** One input per path in the scope's changed-file set. */
  inputs: SelectionInput[];
};

/**
 * collectSelectionInputs reads the diff metadata over the scope's
 * range and pairs it with the scope's changed-file set.
 *
 * The set is the scope's, always. The metadata only enriches it: a
 * path with no metadata entry keeps an unknown size and an unknown
 * status, and stays in scope.
 */
export async function collectSelectionInputs(
  execFile: ExecFileLike,
  repoDir: string,
  scope: DiffScope,
  errlog?: LogFn,
): Promise<CollectedDiff> {
  const base = ["-c", "core.quotePath=false", "diff", "--no-renames"];
  const numstatByPath = await readNumstat(execFile, repoDir, base, scope.range, errlog);
  const statusByPath = await readNameStatus(execFile, repoDir, base, scope.range, errlog);

  const inputs: SelectionInput[] = scope.changedFiles.map((path) => {
    const sizes = numstatByPath.get(path);
    const status = statusByPath.get(path);
    return {
      path,
      // A missing entry means "not measured", not zero. Leaving the
      // size absent keeps that fact all the way to the selector and
      // the chunk planner; a zero would read as a measured empty file.
      ...(sizes
        ? { size: { added: sizes.added, deleted: sizes.deleted, binary: sizes.binary } }
        : {}),
      ...(status ? { status } : {}),
    };
  });

  // A path in the scope with no numstat entry has no measured size.
  // Zero is NOT a safe default here: it would let such a file sail
  // past the too_large gate while the footer asserted confident
  // coverage. The honest reading is "size unknown", and the repo's
  // invariant is that doubt reviews MORE, never less — so the file
  // stays in scope and the gap is logged for the operator.
  const unmeasured: string[] = [];
  for (const path of scope.changedFiles) {
    if (!numstatByPath.has(path)) unmeasured.push(path);
  }
  if (unmeasured.length > 0) {
    errlog?.("select", "changed file has no numstat entry; size unknown", {
      count: unmeasured.length,
      paths: unmeasured.slice(0, 10),
    });
  }

  return { range: scope.range, inputs };
}

async function readNumstat(
  execFile: ExecFileLike,
  repoDir: string,
  base: readonly string[],
  range: string,
  errlog?: LogFn,
): Promise<Map<string, { added: number; deleted: number; binary: boolean }>> {
  try {
    const out = await execFile(
      "git",
      [...base, "--numstat", range],
      { cwd: repoDir, timeout: 30_000, maxBuffer: SELECTION_OUTPUT_CAP },
    );
    if (typeof out?.exitCode === "number" && out.exitCode !== 0) {
      throw new Error(`git diff --numstat exited ${out.exitCode}`);
    }
    return parseNumstat(String(out?.stdout ?? ""));
  } catch (err) {
    errlog?.("select", "git diff --numstat failed; sizes are unknown", {
      err: String(err instanceof Error ? err.message : err),
    });
    return new Map();
  }
}

async function readNameStatus(
  execFile: ExecFileLike,
  repoDir: string,
  base: readonly string[],
  range: string,
  errlog?: LogFn,
): Promise<Map<string, string>> {
  try {
    const out = await execFile(
      "git",
      [...base, "--name-status", range],
      { cwd: repoDir, timeout: 30_000, maxBuffer: SELECTION_OUTPUT_CAP },
    );
    if (typeof out?.exitCode === "number" && out.exitCode !== 0) {
      throw new Error(`git diff --name-status exited ${out.exitCode}`);
    }
    return parseNameStatus(String(out?.stdout ?? ""));
  } catch (err) {
    errlog?.("select", "git diff --name-status failed; statuses are unknown", {
      err: String(err instanceof Error ? err.message : err),
    });
    return new Map();
  }
}

/**
 * runSelection is the one-shot convenience the stage and `--preview`
 * both call, so the two cannot drift. It never throws: a metadata read
 * failure leaves the sizes and statuses unknown, and the scope's files
 * are all reviewed.
 */
export async function runSelection(opts: {
  execFile: ExecFileLike;
  fs: FsLike;
  repoDir: string;
  scope: DiffScope;
  env: Record<string, string | undefined>;
  errlog?: LogFn;
}): Promise<SelectionResult> {
  const rules = await loadReviewRules(opts.fs, opts.repoDir, opts.env, opts.errlog);
  const { range, inputs } = await collectSelectionInputs(
    opts.execFile,
    opts.repoDir,
    opts.scope,
    opts.errlog,
  );
  const decisions = selectFiles(inputs, rules);
  return {
    range,
    decisions,
    reviewedPaths: decisions.filter((d) => d.willReview).map((d) => d.path),
    excludedDecisions: decisions.filter((d) => !d.willReview),
  };
}
