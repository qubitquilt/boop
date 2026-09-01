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

  log("clone", "cloning repo", { dir: paths.repoDir });
  await execFile(
    "git",
    [
      "-c", "protocol.version=2",
      "clone",
      "--depth", "50",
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
    dir: paths.repoDir,
    range: `${baseRef}...${headSha}`,
  });
  const lfsTimeoutMs = 10 * 60 * 1000;
  let lfsPaths: string[];
  try {
    lfsPaths = await lfsPathsFromDiff(
      paths.repoDir,
      `${baseRef}...${headSha}`,
      execFile,
      { env: gitEnv, log },
    );
  } catch (err) {
    log("clone", "LFS path lookup failed; falling back to full pull", {
      dir: paths.repoDir,
      err: String(err instanceof Error ? err.message : err),
    });
    await pullLfsAll(paths.repoDir, execFile, { env: gitEnv, timeoutMs: lfsTimeoutMs, log, warn: log });
    return;
  }
  if (lfsPaths.length === 0) {
    log("clone", "skipping LFS pull (no LFS paths in diff)", { dir: paths.repoDir });
    return;
  }
  await pullLfsPaths(paths.repoDir, lfsPaths, execFile, {
    env: gitEnv,
    timeoutMs: lfsTimeoutMs,
    log,
  });
}
