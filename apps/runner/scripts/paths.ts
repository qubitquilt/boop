// BOOP_HOME path convention for local runs (`bun run review`).
//
// Convention (no manual configuration):
//   $BOOP_HOME (default ~/.boop) is the boop home dir. Every local
//   review run of a given PR at a given head SHA resolves to one
//   stable directory pair:
//
//     $BOOP_HOME/reviews/<org>-<repo>/<pr#>/<commit-hash>/workdir
//     $BOOP_HOME/reviews/<org>-<repo>/<pr#>/<commit-hash>/output
//
// Re-running `bun run review owner/repo#N` resolves the same dirs
// (the head SHA comes from `gh pr view`), which makes local runs
// idempotent: the clone is fetched/checked out in place instead of
// re-cloned, and the expert-progress snapshot inside workdir lets
// the runner skip experts a previous attempt finished.
//
// The only override is BOOP_HOME. --workdir / --out flags still
// win over the convention when an operator explicitly passes them.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { findingsLedgerPath } from "../src/lib/prior_findings.ts";

export type ReviewRef = {
  owner: string;
  repo: string;
  number: number;
  headSha: string;
};

export type ReviewRunDirs = {
  home: string;
  runDir: string;
  workdir: string;
  output: string;
  // Shared across every run of the same PR (lives above the head
  // SHA dir): the grounding narrative + runs.jsonl index. Authored
  // once, amended on re-reviews; GC never deletes it.
  metaDir?: string;
};

// Expand a leading `~` to the operator's home dir. Paths without
// the prefix pass through untouched (so absolute and relative
// overrides work as written).
export function expandTilde(p: string, home: string = os.homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

// Boop home dir: $BOOP_HOME (tilde-expanded) or ~/.boop. Empty /
// whitespace-only values fall back to the default so `BOOP_HOME=`
// never resolves to a relative "" path.
export function boopHome(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const raw = env.BOOP_HOME?.trim();
  return raw ? expandTilde(raw, home) : path.join(home, ".boop");
}

export function reviewPRDir(
  ref: Pick<ReviewRef, "owner" | "repo" | "number">,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  return path.join(boopHome(env, home), "reviews", `${ref.owner}-${ref.repo}`, String(ref.number));
}

export const REVIEW_META_DIRNAME = "meta";

// Derive the output dir from the findings-ledger layout shared by readers and writers.
export function reviewRunOutputDir(prDir: string, runDirName: string): string {
  return path.dirname(findingsLedgerPath(prDir, runDirName));
}

// Resolve the stable per-PR run directories:
//   <home>/reviews/<org>-<repo>/<pr#>/<sha>/{workdir,output}
export function reviewRunDirs(
  ref: ReviewRef,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): ReviewRunDirs {
  const homeDir = boopHome(env, home);
  const prDir = reviewPRDir(ref, env, home);
  const output = reviewRunOutputDir(prDir, ref.headSha);
  const runDir = path.dirname(output);
  return {
    home: homeDir,
    runDir,
    workdir: path.join(runDir, "workdir"),
    output,
    metaDir: path.join(prDir, REVIEW_META_DIRNAME),
  };
}

// Create the run dirs up front. Idempotent: recursive mkdir, and
// existing dirs (from a previous run of the same PR + SHA) are
// left as-is — that content is what preserves the clone and the
// expert progress snapshot across re-runs. The meta dir is shared
// across every run of the PR; existing narrative/index content is
// never wiped here.
export async function ensureReviewDirs(dirs: ReviewRunDirs): Promise<void> {
  await fs.mkdir(dirs.workdir, { recursive: true });
  await fs.mkdir(dirs.output, { recursive: true });
  // metaDir is optional: explicit --workdir/--out overrides
  // leave it unset, and the run degrades to pre-narrative
  // behavior instead of crashing on dir setup.
  if (dirs.metaDir) {
    await fs.mkdir(dirs.metaDir, { recursive: true });
  }
}

// Shared object store for the repo convention:
//   <home>/repos/<org>-<repo>
// One bare partial clone per repo; per-PR workdir/repos are git
// worktrees of it (see scripts/repo-cache.ts), so a batch of
// reviews of the same repo fetches the tree once instead of
// once per PR.
export function repoCachePath(
  ref: { owner: string; repo: string },
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  return path.join(boopHome(env, home), "repos", `${ref.owner}-${ref.repo}`);
}
