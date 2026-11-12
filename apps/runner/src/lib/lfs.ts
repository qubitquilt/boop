// BOOP-7: LFS path-scoping.
//
// The full `git lfs pull` from BOOP-6 wastes bandwidth on every
// review. A 15 GB LFS monorepo transfers its full object set even
// when the diff only touches ten paths. Run `git lfs ls-files --`
// against the diff range first, then fetch only those paths with
// `git lfs pull --include=<path>` in parallel.
//
// Path safety: the diff range and `git diff --name-only` output are
// PR-controlled. Every path returned by `lfsPathsFromDiff` is
// passed to `git lfs ls-files -- <path>` (the `--` separates paths
// from options so a leading-dash path like `--upload-pack=evil`
// is interpreted as a pathspec, not a flag) and later to
// `git lfs pull --include=<path>`. `--include=` is a flag-shaped
// option that takes a single value, so a path containing `=`
// would be parsed as a name=value pair by some LFS versions.
// We guard against leading-dash and control-character paths here
// so a hostile PR cannot smuggle flags into the LFS argv.
//
// Concurrency: cap parallel fetches at four to avoid hammering
// GitHub's LFS endpoint. A 15 GB repo with thousands of LFS
// files can otherwise exhaust the rate limit on the first review.
//
// Fallback: when `git lfs ls-files` returns an error (typically
// because `git lfs` is not installed in the runner image), fall
// through to a full `git lfs pull`. Log a warning so the operator
// notices; the alternative is to abort the clone, which is the
// louder failure mode but blocks every non-LFS repo on the
// missing-binary error.

import type { ExecFileLike } from "../types.ts";

export const LFS_PULL_CONCURRENCY = 4;

// safeLfsPathShape is the path-shape gate that blocks PR-controlled
// input from becoming a `--upload-pack=evil`-style flag injection
// vector in `git lfs` argv. The same character set the rest of the
// runner uses for refnames is intentionally NOT applied — LFS
// paths come from a real diff and need a wider charset (spaces,
// unicode, leading dots, etc.). The narrow set of rules below is
// the minimum required for argv safety:
//
//   - reject NUL bytes (every string-to-C argv API truncates at
//     the first NUL, so a NUL-containing path silently truncates
//     to the prefix and the runner fetches the wrong path);
//   - reject control characters (whitespace in particular would
//     split argv on the receiving end);
//   - reject leading `-` (argv-injection: `--include=--upload-pack=evil`
//     would be parsed as a second `--include` flag);
//   - reject the empty string (would match every path on `--`).
const forbiddenChars = /[\x00-\x1f\x7f]/;

export function isSafeLfsPath(p: unknown): p is string {
  if (typeof p !== "string") return false;
  if (p.length === 0) return false;
  if (forbiddenChars.test(p)) return false;
  if (p.startsWith("-")) return false;
  return true;
}

// lfsPathsFromDiff returns the LFS-tracked paths present in the
// diff range `baseSha..headSha`. Reads `git diff --name-only` to
// enumerate the diff paths, then `git lfs ls-files -- <path>` for
// each one (the `--` separator keeps leading-dash paths as
// pathspecs, not flags). Returns the unique, sorted set.
//
// Throws when the underlying `git diff` call fails — the diff range
// is the runner's primary input and a failure there should abort
// the review rather than silently produce an empty LFS pull.
//
// Caller-supplied `execFile` runs both git invocations. The
// returned array is the include-list passed to pullLfsPaths; an
// empty array means "no LFS paths in the diff, skip the pull".
//
// `env` (when supplied) is forwarded into both git calls so the
// LFS lookup runs with the same GIT_CONFIG_GLOBAL / HOME / etc.
// as the rest of the clone. Production always passes gitEnv;
// tests that don't care about env can omit it.
export async function lfsPathsFromDiff(
  repoDir: string,
  range: string,
  execFile: ExecFileLike,
  opts: {
    env?: NodeJS.ProcessEnv;
    log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  } = {},
): Promise<string[]> {
  const baseOpts = { cwd: repoDir, timeout: 30_000, maxBuffer: 200_000, ...(opts.env ? { env: opts.env } : {}) };
  // Step 1: enumerate the diff paths.
  const diffOut = await execFile(
    "git",
    ["diff", "--name-only", range],
    baseOpts,
  );
  const rawPaths = String(diffOut?.stdout || "")
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (rawPaths.length === 0) {
    return [];
  }
  // Step 2: filter to LFS-tracked paths. `git lfs ls-files --` takes
  // pathspecs after `--`; we run one call per path so the output is
  // "this exact path is tracked" without scanning the entire LFS
  // object set on every review.
  const lfsSet = new Set<string>();
  for (const p of rawPaths) {
    if (!isSafeLfsPath(p)) continue;
    let stdout: string;
    try {
      const out = await execFile(
        "git",
        ["lfs", "ls-files", "--", p],
        baseOpts,
      );
      stdout = String(out?.stdout || "");
    } catch (err) {
      // F-2 fix: log the dropped path so the operator can tell
      // "not LFS-tracked" (empty stdout) from "lookup failed"
      // (thrown execFile). The original silent catch dropped
      // paths whose LFS lookup hit a transient endpoint error
      // or rate-limit, and the runner then pulled fewer LFS
      // objects than the diff touched — the LLM reviewed those
      // files as LFS pointer text with no operator signal that
      // the pull was partial. A logged warning lets the
      // operator correlate a partial-LFS run with a flaky LFS
      // endpoint.
      opts.log?.("clone", "git lfs ls-files failed for diff path; path excluded from scoped pull", {
        dir: repoDir,
        path: p,
        err: String(err instanceof Error ? err.message : err),
      });
      continue;
    }
    // `git lfs ls-files` output: "<oid> *<path>" per line. Empty
    // stdout means the path is not LFS-tracked. Filter to lines
    // whose path matches the requested path (the command echoes
    // back the exact pathspec, so a non-tracked path produces no
    // matching line).
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // The `*` separator is documented in git-lfs/git-lfs#2792
      // and is stable across all supported git-lfs versions.
      const starIdx = trimmed.indexOf(" *");
      if (starIdx < 0) continue;
      const path = trimmed.slice(starIdx + 2);
      if (path === p) {
        lfsSet.add(path);
        break;
      }
    }
  }
  return Array.from(lfsSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// pullLfsPaths fetches the listed paths in parallel, capped at
// LFS_PULL_CONCURRENCY in flight at a time. Each path is passed
// via `--include=<path>` (the documented git-lfs flag, equivalent
// to GIT_LFS_INCLUDE env but scoped per-call so a single Job
// cannot leak include state across paths).
//
// Empty `paths` is a no-op: the function returns without spawning
// `git lfs` and `debug` logs a "skipping LFS pull, no paths in
// diff" line so the operator chasing "why did no LFS data move?"
// sees the answer in the run log.
export async function pullLfsPaths(
  repoDir: string,
  paths: string[],
  execFile: ExecFileLike,
  opts: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  },
): Promise<void> {
  if (paths.length === 0) {
    opts.log?.("clone", "skipping LFS pull (no LFS paths in diff)", {
      dir: repoDir,
    });
    return;
  }
  opts.log?.("clone", "pulling scoped LFS paths", {
    dir: repoDir,
    count: paths.length,
    concurrency: LFS_PULL_CONCURRENCY,
  });
  let next = 0;
  const workers = Array.from({ length: Math.min(LFS_PULL_CONCURRENCY, paths.length) }, () => worker());
  // F-1 fix: use Promise.allSettled so a single failing worker
  // does not leak sibling rejections into the Node unhandledRejection
  // trap (Node 15+ exits the process by default). Wait for every
  // worker to settle, then surface the first failure (if any) so
  // the caller still sees the real error and aborts the review.
  const results = await Promise.allSettled(workers);
  const firstRejection = results.find(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  if (firstRejection) {
    throw firstRejection.reason instanceof Error
      ? firstRejection.reason
      : new Error(String(firstRejection.reason));
  }
  async function worker(): Promise<void> {
    while (true) {
      const i = next++;
      if (i >= paths.length) return;
      const p = paths[i];
      if (!isSafeLfsPath(p)) continue;
      await execFile(
        "git",
        ["lfs", "pull", `--include=${p}`],
        { cwd: repoDir, env: opts.env, timeout: opts.timeoutMs },
      );
    }
  }
}

// pullLfsAll is the unconditional fallback. Used when
// lfsPathsFromDiff itself errors (typically the "git lfs is not
// installed" case where the per-path lookup fails). The log
// message names the fallback so the operator chasing "why is the
// pull so slow?" sees the reason.
//
// B-2 fix: guard the inner `git lfs pull` the same way the install
// call in cloneRepo is guarded. The fallback's stated trigger is
// "git lfs is not installed", but `git lfs pull` itself requires
// the git-lfs binary. Under that realistic input the original
// fallback threw with `git: 'lfs' is not a git command`, exactly
// the shape of the pre-BOOP-7 bug the scoped pull was written to
// replace. Catch the failure and log a warning so non-LFS repos
// proceed cleanly and LFS repos see the real reason in the run log.
export async function pullLfsAll(
  repoDir: string,
  execFile: ExecFileLike,
  opts: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    warn?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  },
): Promise<void> {
  opts.warn?.("clone", "falling back to full `git lfs pull` (scoped lookup failed)", {
    dir: repoDir,
  });
  try {
    await execFile(
      "git",
      ["lfs", "pull"],
      { cwd: repoDir, env: opts.env, timeout: opts.timeoutMs },
    );
  } catch (err) {
    opts.warn?.("clone", "full `git lfs pull` failed (git-lfs likely missing); skipping LFS pull", {
      dir: repoDir,
      err: String(err instanceof Error ? err.message : err),
    });
  }
}
