// BOOP-358: the authoritative review scope.
//
// One owner for the changed-file set. The scope answers "which files
// does this PR change?", and every consumer downstream — the prompt,
// the file selector, the validator, the anchor resolver — reads that
// one answer.
//
// The retro (#25551) showed what happens when nobody owns it: the
// clone's shallow history made `git diff base...head` fail, the
// pipeline fell back to a two-dot tree compare, and the review's file
// set became 8,900 of 10,145 files. Six of the eight kept findings
// landed on files the PR never touched. The failure was silent — the
// review shipped and nothing said the scope was wrong.
//
// This module ends that. The scope is resolved once, from the
// three-dot range, and when it cannot be resolved the run is REFUSED
// with a non-retryable error (ADR-RETRO-C-01). There is no degraded
// mode, no two-dot snapshot, and no "review everything" fallback.
//
// A scope has two parts:
//
//   - the range: `base...head`, or `previousHead...head` when the
//     checkpoint gate permits narrowing. It is a coordinate, and the
//     ref-safety asserts in `security.ts` stay armed on it.
//   - the changed-file set: the paths that range touches. It is what
//     the review is about, and it is what the validator checks a
//     finding against.
//
// The set comes from the local clone. The GitHub API's file list is a
// CROSS-CHECK, not a second source: it knows the PR better than the
// clone does, but it cannot supply the diff text the review reads,
// and it describes the whole PR rather than a narrowed re-review's
// delta. So it is used the one way it is strictly better than the
// clone — to catch a clone whose base is wrong. A path the clone
// reports and the API does not is a path the PR never changed, and
// the run refuses.

import type { Ctx, Deps, ExecFileLike, FsLike, LogFn, OctokitLike } from "../types.ts";
import { assertSafeRef, assertSafeSha, reviewRange } from "./security.ts";
import { gitEnvNoPrompt } from "./git.ts";

/**
 * DiffScope is the resolved answer: the range to walk and the files
 * the range touches.
 */
export type DiffScope = {
  /** The git range the review walks. */
  range: string;
  /**
   * Every path the range touches. This is the authoritative
   * changed-file set — not the subset the selector reviews, which is
   * a decision made *about* this set.
   */
  changedFiles: string[];
  /**
   * True when the GitHub API confirmed the set against the PR. False
   * when the check could not run (no API client, the PR moved under
   * the clone, the file list is truncated) — the absence of a check is
   * not a failed check.
   */
  crossChecked: boolean;
};

/**
 * RANGE_UNAVAILABLE is what a prompt prints when no range could be
 * derived. It is a sentinel, not a range, so it carries its own
 * instruction: a model that reads a `range:` slot or a `git_diff`
 * hint must not pass it to git.
 */
export const RANGE_UNAVAILABLE = "(unavailable — do not run git_diff)";

/**
 * ScopeError is the refusal. It is non-retryable on purpose: an
 * unscopable base is not a flaky git call, it is a wrong clone, and
 * retrying it would ship a review of the wrong file set. The
 * orchestrator honours the flag (`workflow.ts`), so the run stops at
 * the first attempt and the reason reaches the Job log and the
 * status comment.
 */
export class ScopeError extends Error {
  readonly nonRetryable = true;

  constructor(message: string) {
    super(message);
    this.name = "ScopeError";
  }
}

/**
 * DiffScopeDeps is what the resolver needs from the run. It is a
 * narrow slice on purpose: the resolver runs in the scope sub-stage,
 * before the review proper, and it must not be able to reach into
 * anything else.
 */
export type DiffScopeDeps = {
  execFile: ExecFileLike;
  /** The local clone. */
  repoDir: string;
  /**
   * The clone's git credential config, when the clone wrote one. The
   * merge-base recovery fetches through the same credentials the
   * clone used, or the fetch asks for a password on a pod with no
   * terminal to ask on.
   */
  gitconfig?: string;
  /**
   * The fs seam, for the gitconfig existence check. GIT_CONFIG_GLOBAL
   * REPLACES the caller's whole git configuration, so the override
   * applies only when the file is actually there.
   */
  fs?: FsLike;
  /** The API client, when the run has one. */
  octokit?: OctokitLike | null;
  /**
   * Reads the PR's changed-file list when the run has no Octokit
   * client. The local `bun run review` path provides it through
   * `gh`.
   *
   * It returns null when the list cannot be trusted as a description
   * of THIS clone's head, which skips the cross-check. A reader that
   * throws is treated the same way: the check is skipped, never
   * failed.
   */
  listPrFiles?: (ctx: Ctx) => Promise<string[] | null>;
  log?: LogFn;
  errlog?: LogFn;
};

const SCOPE_OUTPUT_CAP = 8 * 1024 * 1024;
const SCOPE_TIMEOUT_MS = 30_000;

/**
 * resolveDiffScope establishes the run's scope, or refuses the run.
 *
 * The order is fixed: the range first (it is the coordinate every
 * consumer reads), then the file set over that range, then the
 * cross-check. A failure in the first two is a refusal. A failure in
 * the third is a skipped check, not a refusal — the check is extra
 * assurance, not the source of the answer.
 */
export async function resolveDiffScope(
  ctx: Ctx,
  deps: DiffScopeDeps,
): Promise<DiffScope> {
  if (typeof deps.execFile !== "function") {
    throw new ScopeError("cannot scope diff: the run has no way to read the clone");
  }
  if (!deps.repoDir) {
    throw new ScopeError("cannot scope diff: no repository was cloned");
  }
  const range = reviewRange(ctx);
  if (!range) {
    throw new ScopeError(
      "cannot scope diff: the PR coordinates do not name a diff range",
    );
  }
  const changedFiles = await readChangedFiles(ctx, deps, range);
  const crossChecked = await crossCheckAgainstPr(ctx, deps, changedFiles);
  return { range, changedFiles, crossChecked };
}

/**
 * scopeRange is the range the review walks.
 *
 * The resolved scope's range when there is one — it already accounts
 * for a caller pin, because the resolver derives its range from the
 * same helper. The caller's pin when the scope has not been resolved.
 * The coordinate range otherwise.
 *
 * One field carries one coordinate: `ctx.diffRange` is the CALLER's
 * pin and nothing else writes it, so the checkpoint gate can read it
 * without mistaking the scope's own answer for a pin.
 */
export function scopeRange(
  ctx: Partial<Ctx> | undefined | null,
  /** A caller-level pin, when the caller carries one on its deps. */
  callerPin?: string,
): string | undefined {
  return ctx?.scope?.range ?? ctx?.diffRange ?? callerPin ?? reviewRange(ctx);
}

/**
 * establishedScopeRange returns the range of the scope this run
 * actually resolved, or undefined.
 *
 * Unlike `scopeRange`, it never fabricates a coordinate range. A
 * prompt that quotes a range to a model must quote the one the review
 * read: after a degraded scope resolution, `base...head` is exactly
 * the range the run refused to trust, and handing it to `git_diff`
 * recreates the scope disagreement this ticket closes.
 */
export function establishedScopeRange(
  ctx: Partial<Ctx> | undefined | null,
): string | undefined {
  return ctx?.scope?.range;
}

/**
 * scopeForRun returns the run's scope, resolving it when this pod has
 * not resolved it yet.
 *
 * The resolution is memoized on ctx, so a pod resolves the scope once
 * no matter how many consumers ask for it. A scope that cannot be
 * resolved comes back as null rather than as a throw: the consumer
 * decides what an unscopable run means for it, and most of them
 * degrade rather than fail. The stage that owns the run's premise —
 * the scope sub-stage — uses `resolveDiffScope` directly, so the
 * refusal is loud there and only there.
 */
export async function scopeForRun(
  ctx: Ctx,
  deps: DiffScopeDeps,
): Promise<DiffScope | null> {
  if (ctx.scope) return ctx.scope;
  try {
    const scope = await resolveDiffScope(ctx, deps);
    ctx.scope = scope;
    return scope;
  } catch (err) {
    deps.errlog?.("scope", "the scope could not be resolved", {
      err: errText(err),
    });
    return null;
  }
}

/**
 * scopeDepsFrom builds the resolver's narrow dependency slice from the
 * run's deps. The repo directory falls back to the context's, because
 * the local run path keeps it there.
 */
export function scopeDepsFrom(deps: Deps, ctx?: Ctx): DiffScopeDeps {
  return {
    execFile: deps.execFile,
    repoDir: deps.paths?.repoDir || ctx?.paths?.repoDir || ctx?.repoDir || "",
    gitconfig: deps.paths?.gitconfig,
    fs: deps.fs,
    octokit: deps.getOctokit?.() ?? null,
    log: deps.log,
    errlog: deps.errlog,
  };
}

/**
 * readChangedFiles lists the paths the range touches.
 *
 * The listing is rename-aware (git's default): a renamed file is one
 * path, the one the PR leaves behind. The API's file list agrees with
 * that shape, which is what makes the cross-check meaningful.
 */
async function readChangedFiles(
  ctx: Ctx,
  deps: DiffScopeDeps,
  range: string,
): Promise<string[]> {
  try {
    return await gitChangedFiles(deps, range);
  } catch (err) {
    // The shallow-clone recovery: a clone whose depth does not reach
    // the merge base cannot resolve a three-dot range. Deepen both
    // refs and retry once. The recovery only fires on the shapes it
    // can fix, so a normal run never pays the fetch.
    deps.errlog?.("scope", "the diff could not be read; trying the merge-base recovery", {
      range,
      err: String(err instanceof Error ? err.message : err),
    });
    const recovered = await ensureMergeBase(ctx, deps, err);
    if (!recovered) {
      throw new ScopeError(
        `cannot scope diff: the range ${range} could not be read (${errText(err)})`,
      );
    }
    try {
      return await gitChangedFiles(deps, range);
    } catch (retryErr) {
      throw new ScopeError(
        `cannot scope diff: the range ${range} could not be read after the merge-base recovery (${errText(retryErr)})`,
      );
    }
  }
}

async function gitChangedFiles(
  deps: DiffScopeDeps,
  range: string,
): Promise<string[]> {
  const out = await deps.execFile(
    "git",
    ["-c", "core.quotePath=false", "diff", "--name-only", range],
    { cwd: deps.repoDir, timeout: SCOPE_TIMEOUT_MS, maxBuffer: SCOPE_OUTPUT_CAP },
  );
  // The real execFile rejects on a non-zero exit, but a fake that
  // resolves with an exit code must not read as an empty diff.
  if (typeof out?.exitCode === "number" && out.exitCode !== 0) {
    throw new Error(
      `git diff --name-only exited ${out.exitCode}${out.stderr ? `: ${out.stderr.trim()}` : ""}`,
    );
  }
  return String(out?.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function errText(err: unknown): string {
  return String(err instanceof Error ? err.message : err);
}

// --- the GitHub API cross-check ------------------------------------------

// GitHub's pull-request file list is capped at 3000 files. A PR past
// the cap gets a truncated list, and a truncated list would look like
// a disagreement — so the check is skipped rather than believed.
const API_FILES_MAX = 3000;
const API_FILES_PAGE_SIZE = 100;

/**
 * crossCheckAgainstPr compares the clone's file set with the PR's.
 *
 * The check is one-directional on purpose: every path the CLONE
 * reports must be a path the PR changed. The reverse does not hold —
 * the API knows about files the clone cannot see (a file the PR
 * changed and the clone's base already contains), and a missing file
 * is not a reason to refuse.
 *
 * The check is skipped when it cannot be trusted: no API client, no
 * PR coordinates, an API call that failed, a PR whose head moved
 * under the clone, or a file list the API truncated. Each skip is
 * logged, because a silent skip reads like a check that passed.
 */
async function crossCheckAgainstPr(
  ctx: Ctx,
  deps: DiffScopeDeps,
  changedFiles: string[],
): Promise<boolean> {
  if (!ctx.prOwner || !ctx.prRepo || ctx.prNumber === undefined || ctx.prNumber === "") {
    return false;
  }
  const apiFiles = await readPrFileList(ctx, deps);
  if (!apiFiles) {
    return false;
  }
  if (apiFiles.length >= API_FILES_MAX) {
    deps.errlog?.("scope", "the API file list is truncated; the cross-check was skipped", {
      files: apiFiles.length,
    });
    return false;
  }
  const apiSet = new Set(apiFiles);
  const outside = changedFiles.filter((path) => !apiSet.has(path));
  if (outside.length > 0) {
    // The clone disagrees with the PR about what changed. That is the
    // retro's failure exactly: a review over a file set the PR never
    // produced. The run is refused, not degraded.
    throw new ScopeError(
      `cannot scope diff: ${outside.length} path(s) the clone reports are not in the PR's file list (${outside.slice(0, 5).join(", ")})`,
    );
  }
  deps.log?.("scope", "the API confirmed the changed-file set", {
    files: changedFiles.length,
  });
  return true;
}

/**
 * readPrFileList reads the PR's changed-file list, or null when the
 * list cannot be trusted as a description of THIS clone's head.
 *
 * Two readers answer the same question. The production run holds an
 * Octokit client; the local `bun run review` path provides the seam
 * and reads the list through `gh`. Both return null when the list
 * describes a different head than the clone's, and a reader that
 * throws is treated the same way: the check is skipped, never failed.
 */
async function readPrFileList(
  ctx: Ctx,
  deps: DiffScopeDeps,
): Promise<string[] | null> {
  if (deps.listPrFiles) {
    try {
      return await deps.listPrFiles(ctx);
    } catch (err) {
      deps.errlog?.("scope", "the PR file list could not be read; the cross-check was skipped", {
        err: errText(err),
      });
      return null;
    }
  }
  const octokit = deps.octokit;
  if (!octokit || typeof octokit.rest?.pulls?.listFiles !== "function") {
    return null;
  }
  try {
    return await readApiChangedFiles(octokit, ctx);
  } catch (err) {
    deps.errlog?.("scope", "the API cross-check could not run; the scope stands on the clone alone", {
      err: errText(err),
    });
    return null;
  }
}

/**
 * fileListDescribesHead reports whether a PR file list read now still
 * describes this clone's head.
 *
 * The rule has one owner because two readers ask it: the production
 * Octokit path here and the local `gh` preview reader in
 * `scripts/pr_files.ts`. A head that cannot be read at all is not a
 * moved head — the list is trusted, and the cross-check proceeds.
 */
export function fileListDescribesHead(
  ctx: Pick<Ctx, "prHeadSha">,
  headSha: unknown,
): boolean {
  if (typeof headSha !== "string" || headSha === "") return true;
  return headSha === ctx.prHeadSha;
}

/**
 * readApiChangedFiles returns the PR's file list, or null when the
 * list cannot be trusted as a description of THIS clone's head.
 */
async function readApiChangedFiles(
  octokit: OctokitLike,
  ctx: Ctx,
): Promise<string[] | null> {
  const pullNumber = Number(ctx.prNumber);
  if (!Number.isInteger(pullNumber) || pullNumber <= 0) {
    return null;
  }
  // The list describes the PR's current head. When the head has moved
  // past the clone's, the two answer different questions and the
  // comparison would be meaningless.
  if (typeof octokit.rest?.pulls?.get === "function") {
    const { data } = await octokit.rest.pulls.get({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      pull_number: pullNumber,
    });
    if (!fileListDescribesHead(ctx, data?.head?.sha)) {
      return null;
    }
  }
  const files: string[] = [];
  for (let page = 1; ; page++) {
    const { data } = await octokit.rest.pulls.listFiles({
      owner: ctx.prOwner,
      repo: ctx.prRepo,
      pull_number: pullNumber,
      per_page: API_FILES_PAGE_SIZE,
      page,
    });
    const batch = Array.isArray(data) ? data : [];
    for (const entry of batch) {
      const name = entry?.filename;
      if (typeof name === "string" && name) files.push(name);
    }
    if (batch.length < API_FILES_PAGE_SIZE) break;
    if (files.length >= API_FILES_MAX) break;
  }
  return files;
}

// --- the merge-base recovery ---------------------------------------------

// The runner's clone stage (apps/runner/src/lib/git.ts) fetches
// per-ref at depth=200 for speed, which leaves the clone unable to
// find the merge base on a branch whose shallow history does not
// include the common ancestor with the base ref. Without a merge
// base, `git diff <base>...<head>` fails and the scope cannot be
// established.
//
// The fix is to deepen the base ref on demand the first time the
// scope walks the diff. `git fetch --depth=<n> origin <ref>` extends
// the local shallow boundary to that depth from the ref; combined
// with the head sha already in the object store, the merge base
// resolves. The depth comfortably covers any realistic fork-off point
// (500 commits) so a long-lived fork branch does not retrigger this
// fixup.
//
// The fetch is bounded by the same budget as the scope itself (it is
// best-effort: if the fetch fails — auth, 404 on a deleted ref,
// network — the scope is refused, which is the fail-closed answer).
// The fetch only runs when the diff fails with the merge-base error,
// so a normal PR does not pay the cost.
const MERGE_BASE_FETCH_DEPTH = 500;

// fileExists reports whether a path is there. A path that is
// absent must not be handed to git as a config file: GIT_CONFIG_GLOBAL
// REPLACES the global config, so pointing git at a missing file
// silently discards the caller's whole git configuration.
async function fileExists(
  fs: FsLike | undefined,
  path: string,
): Promise<boolean> {
  if (!fs || typeof fs.stat !== "function") return false;
  try {
    await fs.stat(path);
    return true;
  } catch {
    return false;
  }
}
const MERGE_BASE_FETCH_TIMEOUT_MS = 60_000;

/**
 * ensureMergeBase deepens the clone's history so a three-dot range
 * can resolve. It returns true when the fetch landed.
 *
 * Moved here from `classify.ts` so the recovery has one owner: the
 * scope resolves the range, so the scope owns the recovery that makes
 * the range resolvable.
 */
async function ensureMergeBase(
  ctx: Ctx,
  deps: DiffScopeDeps,
  err: unknown,
): Promise<boolean> {
  // Only fetch on the specific failure shapes we can fix. The
  // shallow-clone scenario (a stacked PR whose base ref is a
  // remote branch the runner never fetched) produces
  // `fatal: ambiguous argument '<ref>...<sha>': unknown
  // revision or path not in the working tree` from
  // `git diff`. The pre-fix behavior also logged `no merge
  // base` for some git versions, so we still match it. Other
  // git errors (auth, missing file, bad range) are unchanged.
  const msg = errText(err);
  const recoverable =
    /no merge base/i.test(msg) ||
    /unknown revision/i.test(msg) ||
    /ambiguous argument/i.test(msg);
  if (!recoverable) {
    return false;
  }
  if (!ctx.prBaseRef || !ctx.prHeadSha) {
    return false;
  }
  // Defense in depth: assertSafeRef already vetted ctx.prBaseRef
  // when reviewRange built the diff string. Re-asserting here
  // costs nothing and protects against a future Ctx mutation.
  let baseRef: string;
  let headSha: string;
  try {
    baseRef = assertSafeRef("PR_BASE_REF", ctx.prBaseRef);
    headSha = assertSafeSha("PR_HEAD_SHA", ctx.prHeadSha);
  } catch {
    return false;
  }
  try {
    // Deepen BOTH refs. The boop-210 incident (2026-08-29): the
    // base-ref-only fetch extended `origin/main` to depth 500, but
    // the head SHA's own shallow boundary (200 commits from cloneRepo)
    // still clipped the head's history. The merge base sits at the
    // intersection of both ref chains — fetching the base alone leaves
    // the head half-clipped and the merge base stays unreachable.
    // Fetching the head SHA at the same depth brings its history up
    // to meet the base.
    //
    // BOOP-344: carry the clone's git credential config. cloneRepo
    // authenticates through a `credential.helper = store` file
    // registered in a repo-local gitconfig (GIT_CONFIG_GLOBAL). This
    // fetch omitted that env, so any base ref not already in the
    // object store — the stacked-PR case, whose base is another
    // branch — failed with "could not read Username for
    // 'https://github.com'" and the scope was never established.
    // The guards keep a test fixture without it working unchanged.
    const gitEnv: NodeJS.ProcessEnv = gitEnvNoPrompt();
    // The override applies ONLY when the file is actually there.
    // GIT_CONFIG_GLOBAL REPLACES the global config, so pointing it
    // at a path that does not exist discards the caller's whole git
    // configuration — including the credential helper that made the
    // fetch work. In local review mode the path is the pod's
    // (/tmp/boop-gitconfig) and the file is absent, so the override
    // dropped the operator's working `gh auth` helper and the fetch
    // could not authenticate at all. When the file is missing, the
    // caller's own git config stays in effect.
    if (deps.gitconfig && (await fileExists(deps.fs, deps.gitconfig))) {
      gitEnv.GIT_CONFIG_GLOBAL = deps.gitconfig;
      gitEnv.GIT_CONFIG_NOSYSTEM = "1";
    }
    if (ctx.home) {
      gitEnv.HOME = ctx.home;
    }
    await deps.execFile(
      "git",
      [
        "fetch",
        "--depth",
        String(MERGE_BASE_FETCH_DEPTH),
        "origin",
        baseRef,
        headSha,
      ],
      { cwd: deps.repoDir, timeout: MERGE_BASE_FETCH_TIMEOUT_MS, env: gitEnv },
    );
    deps.log?.("scope", "merge-base fetch succeeded", { baseRef, headSha });
    return true;
  } catch (fetchErr) {
    deps.errlog?.("scope", "merge-base fetch failed", {
      baseRef,
      headSha,
      err: errText(fetchErr),
    });
    return false;
  }
}

