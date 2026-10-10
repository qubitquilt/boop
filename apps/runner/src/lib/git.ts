// Git plumbing: credential file, gitconfig, shallow clone, LFS.
//
// `cloneRepo` is the side-effecting workhorse. It uses a
// git-credential "store" file + gitconfig pair (both 0600 and
// unlinked in cleanup) instead of an inline token URL so the
// installation token never appears in argv, `.git/config`, or
// `ps aux`.
//
// All `git` invocations are scoped to this Job's throwaway config via
// `GIT_CONFIG_GLOBAL` / `GIT_CONFIG_NOSYSTEM` so the host's
// `/etc/gitconfig` cannot pull in a system-wide credential helper.
// `--` is the canonical "stop parsing options" marker; everything
// after it is a positional ref. The
// refnames have already been regex-validated by the caller.

import { assertSafeRef, assertSafeSha } from "./security.ts";
import { lfsPathsFromDiff, pullLfsPaths, pullLfsAll } from "./lfs.ts";
import type { Ctx, CleanupRegistry, Deps, FsLike, ExecFileLike } from "../types.ts";

export function createCleanupRegistry(opts: { errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void }): CleanupRegistry {
  const actions: Array<() => Promise<void> | void> = [];
  return {
    register(fn) {
      actions.push(fn);
    },
    async runAll() {
      const pending = actions.splice(0);
      await Promise.allSettled(
        pending.map(async (fn) => {
          try {
            await fn();
          } catch (err) {
            opts.errlog("cleanup", "cleanup step failed", {
              err: String(err instanceof Error ? err.message : err),
            });
          }
        }),
      );
    },
  };
}

// writeCredentialFile drops a short-lived git-credential "store"
// file with the installation token. The file is created with mode
// 0600 and unlinked in the cleanup phase. Used in place of
// `https://x-access-token:TOKEN@github.com/...` so the token never
// appears in argv or in the resulting .git/config.
//
// The body MUST be in git-credential URL format
// (`https://user:pass@host`), NOT netrc format. The
// `credential.helper = store` registered below reads the URL format
// (gitcredentials(7) § Custom Helpers -> store); netrc format is
// only read by `credential.helper = netrc` (or by git's own
// `_use_netrc` when no helper is set). Writing netrc into a store
// file produces a silent auth failure: the helper finds no
// matching entry, git falls back to prompting on stdin, and the
// runner pod has no TTY -> "could not read Username". The
// pre-existing QUB-116 regression test in git.test.ts already
// encodes the URL format; this function finally agrees with it.
//
// Exported so the BOOP-214 init mode (lib/init_mode.ts) can share
// the credential dance with cloneRepo.
export async function writeCredentialFile(
  token: string,
  fs: FsLike,
  cleanup: CleanupRegistry,
  paths: { netrc: string },
): Promise<void> {
  const body = `https://x-access-token:${token}@github.com\n`;
  await fs.writeFile(paths.netrc, body, { mode: 0o600 });
  cleanup.register(async () => {
    try {
      await fs.unlink(paths.netrc);
    } catch {
      // already gone
    }
  });
}

// writeGitconfig is exported so the BOOP-214 init mode
// (lib/init_mode.ts) can share the credential + gitconfig
// dance with cloneRepo. The function lives here so a
// future change to the runner's git plumbing (e.g.
// switching to a system-level config) only touches one
// place; both cloneRepo and runInitMode call into it.
export async function writeGitconfig(
  fs: FsLike,
  cleanup: CleanupRegistry,
  paths: { netrc: string; gitconfig: string },
): Promise<void> {
  const body = [
    "[credential]",
    `    helper = store --file=${paths.netrc}`,
    "[safe]",
    "    directory = *",
    "",
  ].join("\n");
  await fs.writeFile(paths.gitconfig, body, { mode: 0o600 });
  cleanup.register(async () => {
    try {
      await fs.unlink(paths.gitconfig);
    } catch {
      // already gone
    }
  });
}

/**
 * BOOP-362: how much history the review-path clone keeps.
 *
 * The clone was `--depth 50`, which is enough to diff and not
 * enough to answer "why is this code shaped like this". Measured
 * across four real repos before choosing (full table in the
 * ticket):
 *
 *   repo     depth 50   depth 200   depth 500
 *   gin        10 MB       11 MB       11 MB
 *   axios      28 MB       30 MB       30 MB
 *   react      37 MB       47 MB       53 MB
 *   linux   1491 MB     2229 MB     2348 MB
 *
 * 200 buys 10x the commits of 50 for +2 MB on an ordinary repo.
 * 500 adds nothing on repos under a few thousand commits because
 * the history is not that long — gin and axios are already fully
 * cloned at 200 — so it only pays on the largest repos, which are
 * exactly the ones least likely to fit a tenant PVC.
 *
 * This also matches the `git fetch --depth 200` the review path
 * already ran for the base ref and head SHA, so a deepening here
 * stops widening an existing gap between the clone and the fetch.
 */
export const REVIEW_CLONE_DEPTH = 200;

type CloneRepoDeps = {
  fs: FsLike;
  execFile: ExecFileLike;
  paths: { repoDir: string; netrc: string; gitconfig: string };
  cleanup: CleanupRegistry;
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  postStatus?: (stage: string) => Promise<void>;
};

export async function cloneRepo(
  token: string,
  ctx: Ctx,
  deps: CloneRepoDeps,
): Promise<void> {
  const { fs, execFile, paths, cleanup, log, postStatus } = deps;
  await fs.rm(paths.repoDir, { recursive: true, force: true });
  await fs.mkdir(paths.repoDir, { recursive: true });
  await writeCredentialFile(token, fs, cleanup, paths);
  await writeGitconfig(fs, cleanup, paths);

  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: paths.gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: ctx.home,
  };

  const baseRef = assertSafeRef("PR_BASE_REF", ctx.prBaseRef);
  const headSha = assertSafeSha("PR_HEAD_SHA", ctx.prHeadSha);

  // BOOP-215: tenant-PVC checkout. When the receiver has
  // provisioned a per-tenant PVC (BOOP-214), the .git/
  // directory already exists; skip the clone and run a
  // scoped fetch + checkout instead. The first review of
  // a freshly onboarded PVC hits the empty-PVC fallback
  // (the BOOP-214 init Job ran but the receiver's
  // onboarding helper did not write the .git into the
  // PVC yet — the init Job does; the runner's checkout
  // runs after the next review's clone, which is
  // detected via the git rev-parse probe below).
  if (ctx.tenantRepo) {
    log("clone", "tenant PVC checkout", {
      tenant: ctx.tenantRepo,
      mount: ctx.repoMountPath,
      dir: paths.repoDir,
    });
    await tenantPVCFetchAndCheckout(paths.repoDir, ctx, baseRef, headSha, gitEnv, execFile, log);
    if (postStatus) {
      await postStatus("clone");
    }
    await runLfsScopedPull(paths.repoDir, ctx, baseRef, headSha, gitEnv, execFile, log);
    return;
  }

  log("clone", "cloning repo", { dir: paths.repoDir });
  await execFile(
    "git",
    [
      "-c", "protocol.version=2",
      "clone",
      // BOOP-362: was 50. Enough to diff, not enough to explain.
      // See REVIEW_CLONE_DEPTH for the measurements behind 200.
      "--depth", String(REVIEW_CLONE_DEPTH),
      "--no-single-branch",
      `https://github.com/${ctx.prOwner}/${ctx.prRepo}.git`,
      paths.repoDir,
    ],
    { env: gitEnv, timeout: 5 * 60 * 1000 },
  );

  if (postStatus) {
    await postStatus("clone");
  }

  // BOOP-200: register LFS smudge / clean filters scoped to this
  // clone. `--local` writes to .git/config (the repo-local config)
  // instead of touching the system or global gitconfig, so the
  // filters cannot leak into the next Job's clone or the runner
  // pod's other working trees. Runs after the clone so .git exists
  // and `git lfs install` has somewhere to land the config entries.
  //
  // B-1 fix: guard the install call. The runtime image does not
  // ship git-lfs (`apt-get install ... ca-certificates git libffi8
  // libssl3 zlib1g` in apps/runner/Dockerfile:397), so
  // `git lfs install --local` exits with `git: 'lfs' is not a git
  // command`. The throw propagates out of cloneRepo and aborts
  // every review before the BOOP-201 fallback path can fire. The
  // scoped pull's catch block already anticipates "git lfs is not
  // installed" — the install call must reach that fallback rather
  // than abort the clone. We catch ENOENT-style failures and any
  // spawn error, log a warning, and let the lfsPathsFromDiff
  // fallback below decide whether to do a full pull.
  log("clone", "registering LFS filters (--local)", { dir: paths.repoDir });
  try {
    await execFile(
      "git",
      ["lfs", "install", "--local"],
      { env: gitEnv, cwd: paths.repoDir, timeout: 60_000 },
    );
  } catch (err) {
    log("clone", "git lfs install --local failed (git-lfs likely missing); proceeding without LFS filters", {
      dir: paths.repoDir,
      err: String(err instanceof Error ? err.message : err),
    });
  }

  const fetchRefs: string[] = [baseRef, headSha];
  if (ctx.previousHeadSha) {
    fetchRefs.push(assertSafeSha("PR_PREVIOUS_HEAD_SHA", ctx.previousHeadSha));
  }
  await execFile(
    "git",
    [
      "fetch",
      "--depth", "200",
      "origin",
      "--",
      ...fetchRefs,
    ],
    { env: gitEnv, cwd: paths.repoDir, timeout: 5 * 60 * 1000 },
  );
  await execFile(
    "git",
    [
      "checkout",
      headSha,
    ],
    { env: gitEnv, cwd: paths.repoDir },
  );

  await runLfsScopedPull(paths.repoDir, ctx, baseRef, headSha, gitEnv, execFile, log);
}

// tenantPVCFetchAndCheckout is the BOOP-215 cached path.
// Skits the rm + mkdir + clone + lfs-install, then runs:
//   1. `git rev-parse --git-dir` to detect the empty-PVC
//      case (the BOOP-214 init Job did not populate the
//      PVC for this exact (tenant, owner, name) yet —
//      e.g. a fresh-onboard race).
//   2. `git remote set-url origin <tokenized-url>` to
//      refresh the auth header (the installation token
//      in the URL expires before the Job does).
//   3. `git fetch --prune --no-tags origin +refs/heads/
//      <base>:refs/remotes/origin/<base>` to refresh
//      the remote-tracking branch.
//   4. `git checkout -B boop-review <headSha>` — a
//      detached-branch dance so the cached working tree
//      does not drift between reviews. The branch name
//      `boop-review` is the load-bearing signal for
//      a future test that asserts the runner did NOT
//      check out the canonical `<base>` branch.
async function tenantPVCFetchAndCheckout(
  repoDir: string,
  ctx: Ctx,
  baseRef: string,
  headSha: string,
  gitEnv: NodeJS.ProcessEnv,
  execFile: ExecFileLike,
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Promise<void> {
  // Empty-PVC detection. `git rev-parse --git-dir` is the
  // cheapest probe — it succeeds when .git exists (the
  // BOOP-214 init Job populated the PVC) and throws when
  // the directory is empty (the init Job has not yet
  // landed). The catch block falls back to the legacy
  // clone path: `git clone --no-checkout` materialises
  // the .git/ directory into the empty mount, then a
  // subsequent checkout populates the working tree.
  try {
    await execFile(
      "git",
      ["rev-parse", "--git-dir"],
      { env: gitEnv, cwd: repoDir, timeout: 10_000 },
    );
  } catch {
    log("clone", "tenant PVC empty; cloning into mount as one-time fallback", {
      dir: repoDir,
      tenant: ctx.tenantRepo,
      mount: ctx.repoMountPath,
    });
    await execFile(
      "git",
      [
        "-c", "protocol.version=2",
        "clone",
        "--no-checkout",
        `https://github.com/${ctx.prOwner}/${ctx.prRepo}.git`,
        repoDir,
      ],
      { env: gitEnv, timeout: 5 * 60 * 1000 },
    );
    // lfs install --local so the subsequent LFS scoped
    // pull's ls-files probe works.
    try {
      await execFile(
        "git",
        ["lfs", "install", "--local"],
        { env: gitEnv, cwd: repoDir, timeout: 60_000 },
      );
    } catch {
      // BOOP-200 B-1 fallback: missing git-lfs is a
      // non-fatal condition; the LFS scoped pull has
      // its own try/catch for the same reason.
    }
    return;
  }

  // Refresh the auth header. The credential helper the
  // clone path wrote (writeCredentialFile) is scoped to
  // this Job's lifecycle (the runner cleans it up on
  // exit), so the existing remote URL still has the
  // stale token. set-url re-binds the helper's token.
  log("clone", "refreshing remote URL with current token", { dir: repoDir });
  await execFile(
    "git",
    [
      "remote",
      "set-url",
      "origin",
      `https://github.com/${ctx.prOwner}/${ctx.prRepo}.git`,
    ],
    { env: gitEnv, cwd: repoDir, timeout: 30_000 },
  );

  // Refspec fetch — pull the base branch's tip plus the
  // PR's head SHA so `git checkout` can resolve both
  // refs. The refspec write (`+refs/heads/<base>:refs/
  // remotes/origin/<base>`) prevents the fetch from
  // creating new local refs; only the remote-tracking
  // branch updates. `--prune` drops remote-tracking
  // refs for branches the upstream deleted, so a
  // post-rename review does not accidentally check out
  // the stale name.
  log("clone", "fetching remote-tracking branch", {
    dir: repoDir,
    base: baseRef,
    head: headSha,
  });
  await execFile(
    "git",
    [
      "fetch",
      "--prune",
      "--no-tags",
      "origin",
      `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
      `+refs/heads/*:refs/remotes/origin/*`,
    ],
    { env: gitEnv, cwd: repoDir, timeout: 5 * 60 * 1000 },
  );

  // Detached-branch dance: `git checkout -B <branch>
  // <sha>` always moves (or creates) the named branch
  // to point at the SHA, then checks it out. The cached
  // working tree at /work/<tenant>/<owner>-<name>
  // carries forward between reviews without a clobber.
  // The branch name is `boop-review` (a constant) so a
  // future "did the runner clobber the cached tree?"
  // test can `git rev-parse --abbrev-ref HEAD` and
  // assert against the constant.
  log("clone", "checking out head SHA on boop-review branch", {
    dir: repoDir,
    sha: headSha,
  });
  await execFile(
    "git",
    ["checkout", "-B", "boop-review", headSha],
    { env: gitEnv, cwd: repoDir, timeout: 60_000 },
  );
}

// runLfsScopedPull is the shared BOOP-201 scoped-pull
// path; both the clone and cached branches call into it.
// The function is extracted so the cached-path
// branch does not duplicate the diff enumeration +
// fallback logic from the original cloneRepo body.
async function runLfsScopedPull(
  repoDir: string,
  ctx: Ctx,
  baseRef: string,
  headSha: string,
  gitEnv: NodeJS.ProcessEnv,
  execFile: ExecFileLike,
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Promise<void> {
  // BOOP-201: scope the LFS pull to the diff's LFS paths. The
  // full pull from BOOP-200 wastes bandwidth on every review —
  // a 15 GB LFS monorepo transferred its full object set even
  // when the diff only touched ten paths.
  //
  // `lfsPathsFromDiff` enumerates `git diff --name-only <range>`
  // and filters each path through `git lfs ls-files --`. If that
  // lookup throws (typically because `git lfs` is not installed
  // in the runner image, which is the case for non-LFS repos),
  // fall back to a full pull. The fallback logs a warning so
  // the operator notices.
  log("clone", "enumerating LFS paths in diff", {
    dir: repoDir,
    range: `${baseRef}...${headSha}`,
  });
  const lfsTimeoutMs = 10 * 60 * 1000;
  let lfsPaths: string[];
  try {
    lfsPaths = await lfsPathsFromDiff(
      repoDir,
      `${baseRef}...${headSha}`,
      execFile,
      { env: gitEnv, log },
    );
  } catch (err) {
    log("clone", "LFS path lookup failed; falling back to full pull", {
      dir: repoDir,
      err: String(err instanceof Error ? err.message : err),
    });
    await pullLfsAll(repoDir, execFile, { env: gitEnv, timeoutMs: lfsTimeoutMs, log, warn: log });
    return;
  }
  if (lfsPaths.length === 0) {
    log("clone", "skipping LFS pull (no LFS paths in diff)", { dir: repoDir });
    return;
  }
  await pullLfsPaths(repoDir, lfsPaths, execFile, {
    env: gitEnv,
    timeoutMs: lfsTimeoutMs,
    log,
  });
}
