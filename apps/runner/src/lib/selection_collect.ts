// BOOP-297: the selection collector — turning a repo's diff into the
// inputs the pure selector consumes.
//
// `collectSelectionInputs` reads the diff metadata (`--numstat` for
// line counts + the binary marker, `--name-status` for add/delete)
// over the first candidate range git accepts. `runSelection` is the
// one-shot entry point the select sub-stage and `--preview` both call,
// so the dry run and the real run cannot drift.
//
// Failure contract: the collector never throws. When git rejects every
// candidate range it returns `rangeResolved: false`, and the callers treat
// that as a degraded run — the select stage records the degradation so
// the posted review can say so, and the preview exits with an error
// instead of printing an empty table.

import type { ExecFileLike, LogFn } from "../types.ts";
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
  /** The candidate range git accepted. "" when none was accepted. */
  range: string;
  inputs: SelectionInput[];
  /**
   * True when git accepted a candidate range — including the legitimate
   * "empty diff" outcome. False means every candidate failed, which the
   * callers must treat as a degraded run, never as "nothing changed".
   */
  rangeResolved: boolean;
};

/**
 * collectSelectionInputs reads the diff metadata over the first range
 * git accepts. Callers pass candidates in preference order — a
 * three-dot range first, a two-dot direct compare as the fallback that
 * survives a shallow clone without a merge base.
 */
export async function collectSelectionInputs(
  execFile: ExecFileLike,
  repoDir: string,
  ranges: string | readonly string[],
  errlog?: LogFn,
): Promise<CollectedDiff> {
  const candidates = typeof ranges === "string" ? [ranges] : ranges;
  for (const range of candidates) {
    try {
      const base = ["-c", "core.quotePath=false", "diff", "--no-renames"];
      const numstat = await execFile(
        "git",
        [...base, "--numstat", range],
        { cwd: repoDir, timeout: 30_000, maxBuffer: SELECTION_OUTPUT_CAP },
      );
      if (typeof numstat?.exitCode === "number" && numstat.exitCode !== 0) continue;
      const nameStatus = await execFile(
        "git",
        [...base, "--name-status", range],
        { cwd: repoDir, timeout: 30_000, maxBuffer: SELECTION_OUTPUT_CAP },
      );
      if (typeof nameStatus?.exitCode === "number" && nameStatus.exitCode !== 0) continue;
      const numstatByPath = parseNumstat(String(numstat?.stdout ?? ""));
      const statusByPath = parseNameStatus(String(nameStatus?.stdout ?? ""));
      const inputs: SelectionInput[] = [];
      for (const [p, status] of statusByPath) {
        const numstatEntry = numstatByPath.get(p);
        inputs.push({
          path: p,
          added: numstatEntry?.added ?? 0,
          deleted: numstatEntry?.deleted ?? 0,
          binary: numstatEntry?.binary ?? false,
          status,
        });
      }
      // A path in name-status but absent from numstat has no measured
      // size. Zero is NOT a safe default here: it would let such a file
      // sail past the too_large gate while the footer asserted
      // confident coverage. The honest reading is "size unknown", and
      // the repo's invariant is that doubt reviews MORE, never less —
      // so the file stays in scope and the gap is logged for the
      // operator. (git reports every ordinary change in both outputs;
      // this branch exists for the shapes it does not.)
      const unmeasured: string[] = [];
      for (const p of statusByPath.keys()) {
        if (!numstatByPath.has(p)) unmeasured.push(p);
      }
      if (unmeasured.length > 0) {
        errlog?.("select", "changed file has no numstat entry; size unknown", {
          count: unmeasured.length,
          paths: unmeasured.slice(0, 10),
        });
      }
      // A path in numstat but not name-status is also unusual; include
      // it so the review never silently loses a changed file.
      for (const [p, numstatEntry] of numstatByPath) {
        if (!statusByPath.has(p)) {
          inputs.push({
            path: p,
            added: numstatEntry.added,
            deleted: numstatEntry.deleted,
            binary: numstatEntry.binary,
            status: "M",
          });
        }
      }
      return { range, inputs, rangeResolved: true };
    } catch {
      continue;
    }
  }
  return { range: "", inputs: [], rangeResolved: false };
}

/**
 * runSelection is the one-shot convenience the stage and `--preview`
 * both call, so the two cannot drift. It never throws: a collector
 * failure yields `rangeResolved: false` with no decisions, which the callers
 * read as "no selection this run; the whole diff was in scope".
 */
export async function runSelection(opts: {
  execFile: ExecFileLike;
  fs: import("../types.ts").FsLike;
  repoDir: string;
  ranges: string | readonly string[];
  env: Record<string, string | undefined>;
  errlog?: LogFn;
}): Promise<SelectionResult> {
  const rules = await loadReviewRules(opts.fs, opts.repoDir, opts.env, opts.errlog);
  const { range, inputs, rangeResolved } = await collectSelectionInputs(
    opts.execFile,
    opts.repoDir,
    opts.ranges,
    opts.errlog,
  );
  const decisions = selectFiles(inputs, rules);
  return {
    range,
    decisions,
    rangeResolved,
    reviewedPaths: decisions.filter((d) => d.willReview).map((d) => d.path),
    excludedDecisions: decisions.filter((d) => !d.willReview),
  };
}
