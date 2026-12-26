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

import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertSafeRef, assertSafeSha } from "./security.ts";
import { lfsPathsFromDiff, pullLfsPaths, pullLfsAll } from "./lfs.ts";
import { stripTrailingChars } from "./strings.ts";
import type {
  Ctx,
  CleanupRegistry,
  Deps,
  FsLike,
  ExecFileLike,
  PacketDeletion,
  ReviewDeltaStatus,
} from "../types.ts";

export function createCleanupRegistry(opts: { errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void }): CleanupRegistry {
  const actions: Array<() => Promise<void> | void> = [];
  let running: Promise<void> | undefined;
  return {
    register(fn) {
      actions.push(fn);
    },
    async runAll() {
      while (running || actions.length > 0) {
        if (!running) {
          const pending = actions.splice(0);
          // Clear the batch before awaiting callers check for newly registered hooks.
          running = Promise.allSettled(
            pending.map((fn) => Promise.resolve().then(async () => {
              try {
                await fn();
              } catch (err) {
                opts.errlog("cleanup", "cleanup step failed", {
                  err: String(err instanceof Error ? err.message : err),
                });
              }
            })),
          ).then(() => { running = undefined; });
        }
        await running;
      }
    },
  };
}

// Resolve existing ancestors; any missing checkout suffix remains literal.
export async function resolveExistingCheckoutAncestors(checkoutDir: string): Promise<string> {
  try {
    return await realpath(checkoutDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  let current = resolve(checkoutDir);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(await realpath(current), ...missing);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = dirname(current);
      if (parent === current) throw err;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function isInsideCheckout(checkout: string, path: string): boolean {
  const rel = relative(checkout, path);
  // A parent traversal or an absolute relative result lies outside the checkout.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// Allocate before any credential writes so cleanup also covers partial writes.
export async function createCredentialPaths(cleanup: CleanupRegistry, repoDir: string): Promise<{ netrc: string; gitconfig: string }> {
  const dir = await mkdtemp(join(tmpdir(), "boop-credentials-"));
  try {
    // Resolve symlinks on both sides, including existing checkout ancestors.
    const checkout = await resolveExistingCheckoutAncestors(repoDir);
    if (isInsideCheckout(checkout, await realpath(dir))) {
      throw new Error("system temp directory must be outside the repository checkout; set TMPDIR to a directory outside it");
    }
    cleanup.register(() => rm(dir, { recursive: true, force: true }));
    return { netrc: join(dir, "netrc"), gitconfig: join(dir, "gitconfig") };
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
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
// Exported so the BOOP-14 init mode (lib/init_mode.ts) can share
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

// Gitconfig recognizes only these escapes; other control characters stay literal.
function quoteGitconfigValue(value: string): string {
  const escaped = value.replace(/[\\"\n\t\b]/g, (char) => {
    const replacement = ({
      "\\": "\\\\", '"': '\\"', "\n": "\\n", "\t": "\\t", "\b": "\\b",
    } as Record<string, string>)[char];
    if (replacement === undefined) throw new Error("unsupported gitconfig escape");
    return replacement;
  });
  return `"${escaped}"`;
}

// writeGitconfig is exported so the BOOP-14 init mode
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
  // Git invokes credential helpers through a shell. Quote the path for
  // that shell, then quote the complete helper value for gitconfig.
  const shellPath = `'${paths.netrc.replace(/'/g, `'\\''`)}'`;
  const helperValue = `store --file=${shellPath}`;
  const helper = quoteGitconfigValue(helperValue);
  const body = [
    "[credential]",
    `    helper = ${helper}`,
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
 * BOOP-111: how much history the review-path clone keeps.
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

/**
 * stripAmbientGitEnv removes the two ambient-environment classes that
 * must never reach a git child (#1014):
 *
 * - `GIT_CONFIG_*` (and `GIT_CONFIG` itself). Env config outranks
 *   every config file, so a host exporting
 *   `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*` — the
 *   agent pod exports a `credential.…helper = !gh auth …` entry —
 *   silently rewires credential lookup, and a count whose keys are
 *   absent makes every git invocation fail with "missing config
 *   key". Callers that need a config file set `GIT_CONFIG_GLOBAL` /
 *   `GIT_CONFIG_NOSYSTEM` explicitly on the returned env.
 * - `*_TOKEN` / `*_SECRET` values. Git here authenticates from the
 *   0600 credential-store file, never from ambient credentials, and
 *   a child env copied into a test double must not carry values a
 *   failing assertion could print into a log.
 *
 * Both classes are the contract, not incidentals: the
 * `*_TOKEN`/`*_SECRET` suffix rule also removes credential-shaped
 * values git never reads, and narrowing it to variables git
 * consumes would let those values back into envs copied into
 * test doubles. Keep both rules together when editing either
 * copy (scripts/test-env-scrub.mjs, the at-load scrub in
 * git.test.ts).
 */
export function stripAmbientGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key === "GIT_CONFIG" || key.startsWith("GIT_CONFIG_")) continue;
    if (key.endsWith("_TOKEN") || key.endsWith("_SECRET")) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * gitEnvNoPrompt is the base environment for every git call the
 * runner makes.
 *
 * `GIT_TERMINAL_PROMPT=0` makes git fail fast when it needs a
 * credential it does not have, instead of opening a prompt.
 * Without it, a git command that reaches the network without
 * working credentials blocks on "Username for 'https://github.com':"
 * and waits for a human that is not there — in a pod that hangs the
 * Job, and in a local review it stalls the operator's terminal.
 * The failure becomes an error the caller can handle, which is the
 * only useful shape for it.
 *
 * The returned environment is also scrubbed: it is
 * `stripAmbientGitEnv(process.env)` plus the prompt flag above, so
 * ambient `GIT_CONFIG_*` and `*_TOKEN`/`*_SECRET` values never reach
 * the child. A caller that spreads `process.env` directly instead
 * reintroduces the leak this function exists to close.
 */
export function gitEnvNoPrompt(): NodeJS.ProcessEnv {
  return { ...stripAmbientGitEnv(process.env), GIT_TERMINAL_PROMPT: "0" };
}

/**
 * BOOP-385: make the PR's base ref resolvable under the bare name the
 * diff uses.
 *
 * `git clone` creates a local branch only for the remote's default
 * branch, and both fetch paths write the base into the remote-tracking
 * namespace alone (`refs/remotes/origin/<base>`). Every diff and
 * merge-base in the pipeline then names the base bare --
 * `<base>...<head>` from `reviewRangeCandidates`, `git merge-base
 * <base> <sha>` from the checkpoint and the range-diff -- and git
 * resolves a bare name against `refs/heads/<name>` first.
 *
 * For a PR based on `main` that works, because `main` is the default
 * branch. For a PR based on any other branch -- every stacked PR --
 * git fails with "ambiguous argument", and the run degrades in three
 * places at once: the file selector cannot read the diff, the
 * classifier gets no file list and falls back to the tier-default
 * panel instead of a panel tailored to the PR, and the checkpoint
 * cannot compute a merge base, so no re-review ever narrows.
 *
 * Pointing a local ref at the fetched base commit fixes every one of
 * those consumers at once, and changes no string that appears in a
 * review prompt or a checkpoint marker.
 *
 * `git update-ref` rather than `git branch -f`: `branch -f` refuses
 * to move the branch that is checked out, and it refuses a name that
 * is a path prefix of an existing local branch (`feature` when
 * `feature/x` exists), and either refusal leaves the degradation in
 * place. `update-ref` writes exactly the ref it is given, so the two
 * cases the caller has to avoid are checked here instead.
 */
async function ensureLocalBaseRef(
  repoDir: string,
  baseRef: string,
  gitEnv: NodeJS.ProcessEnv,
  execFile: ExecFileLike,
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Promise<void> {
  const git = async (args: string[]): Promise<string> => {
    const { stdout } = await execFile("git", args, {
      env: gitEnv,
      cwd: repoDir,
      timeout: 10_000,
    });
    return String(stdout ?? "").trim();
  };
  // A ref that does not exist is not an error here: `rev-parse
  // --verify` exits 1 when the revision is absent, and anything else
  // — 128 for a git failure, a timeout, a spawn error — is a real
  // failure. Only the exit code 1 means "it is not there", because
  // this log line is the only signal the run gives that the diff may
  // be wrong.
  const revParse = async (rev: string): Promise<string | null> => {
    try {
      return await git(["rev-parse", "--verify", "--quiet", rev]);
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) {
        return null;
      }
      throw err;
    }
  };
  const fail = (msg: string, err: unknown): void => {
    log("clone", msg, {
      baseRef,
      err: String(err instanceof Error ? err.message : err),
    });
  };

  // The commit the fetch landed for the base. Without it there is
  // nothing to point a local ref at.
  let target: string | null;
  try {
    target = await revParse(`refs/remotes/origin/${baseRef}`);
  } catch (err) {
    fail("could not read the fetched base ref; the diff may degrade", err);
    return;
  }
  if (!target) {
    log("clone", "base ref was not fetched; the diff may degrade", { baseRef });
    return;
  }

  // The bare name already resolves to the base commit: nothing to do.
  // The default branch is in this case, so the common path costs one
  // rev-parse and writes nothing.
  let bare: string | null;
  try {
    bare = await revParse(`${baseRef}^{commit}`);
  } catch (err) {
    fail("could not read the base ref; the diff may degrade", err);
    return;
  }
  if (bare === target) {
    log("clone", "base ref already resolves under its bare name", { baseRef });
    return;
  }

  // The base ref is the branch the working tree sits on. Moving it
  // would desync the working tree from HEAD, so it is left alone. The
  // runner's own `boop-review` branch is the one that reaches this:
  // it points at the PR head, not at the base.
  //
  // `--symbolic-full-name HEAD` answers with the fully qualified ref
  // — `refs/heads/<branch>` — or the literal `HEAD` when the tree is
  // detached, so the two cases are told apart by the answer rather
  // than by a failure. The full name matters: a short name is
  // ambiguous when a tag carries the same name as the branch. If HEAD
  // cannot be read at all the state is unknown, and the write is
  // skipped: a write that lands on the wrong branch is worse than a
  // diff that degrades.
  let headRef: string;
  try {
    headRef = await git(["rev-parse", "--symbolic-full-name", "HEAD"]);
  } catch (err) {
    fail("could not read HEAD; the diff may degrade", err);
    return;
  }
  if (headRef === `refs/heads/${baseRef}`) {
    log("clone", "base ref is the checked-out branch; leaving it alone", {
      baseRef,
    });
    return;
  }

  // The write itself. A failure here is not fatal: a PR based on the
  // default branch already resolves, and every consumer degrades
  // exactly the way it did before this helper existed. A review is
  // never failed over a missing ref.
  try {
    await git(["update-ref", `refs/heads/${baseRef}`, target]);
    log("clone", "base ref resolved under its local name", { baseRef });
  } catch (err) {
    fail("could not create a local base ref; the diff may degrade", err);
  }
}

type CloneRepoDeps = {
  fs: FsLike;
  execFile: ExecFileLike;
  paths: { repoDir: string; netrc: string; gitconfig: string };
  cleanup: CleanupRegistry;
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;

  /**
   * Where the repository lives. Defaults to the PR's GitHub
   * repository. It is also the URL the tenant-PVC path re-binds
   * `origin` to, so on a shared PVC the remote follows it.
   *
   * The seam exists so a test can point the real clone at a local
   * bare origin and exercise this path end to end.
   */
  repoUrl?: string;
};

export async function cloneRepo(
  token: string,
  ctx: Ctx,
  deps: CloneRepoDeps,
): Promise<void> {
  const { fs, execFile, paths, cleanup, log } = deps;
  await fs.rm(paths.repoDir, { recursive: true, force: true });
  await fs.mkdir(paths.repoDir, { recursive: true });
  await writeCredentialFile(token, fs, cleanup, paths);
  await writeGitconfig(fs, cleanup, paths);

  const gitEnv: NodeJS.ProcessEnv = {
    ...gitEnvNoPrompt(),
    GIT_CONFIG_GLOBAL: paths.gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: ctx.home,
  };

  const baseRef = assertSafeRef("PR_BASE_REF", ctx.prBaseRef);
  const headSha = assertSafeSha("PR_HEAD_SHA", ctx.prHeadSha);
  const repoUrl = deps.repoUrl ?? `https://github.com/${ctx.prOwner}/${ctx.prRepo}.git`;

  // Three checkout paths. The order is the order the receiver's env
  // decides them:
  //
  //   1. the shared tenant-PVC checkout (BOOP-15), in the shared
  //      mode only;
  //   2. the isolated checkout (BOOP-551), when a cache path is set;
  //   3. the plain clone, when there is no cache to borrow and no
  //      PVC to reuse.
  //
  // The first two end the checkout: they return once their work is
  // done. The third is the code BELOW this point - the clone, the
  // fetch of the base ref and the head, the checkout and the LFS
  // pull - and it falls through into it rather than being a branch
  // of its own.
  //
  // The isolated mode sets BOTH env vars: the PVC is still mounted
  // (it carries the cache and the toolchain caches), so the shared
  // path has to be excluded explicitly rather than by fall-through.
  // An isolated review that fell into the shared path would check
  // out into the shared directory and undo the isolation.

  // BOOP-15: tenant-PVC checkout. When the receiver has
  // provisioned a per-tenant PVC (BOOP-14), the .git/
  // directory already exists; skip the clone and run a
  // scoped fetch + checkout instead. The first review of
  // a freshly onboarded PVC hits the empty-PVC fallback
  // (the BOOP-14 init Job ran but the receiver's
  // onboarding helper did not write the .git into the
  // PVC yet — the init Job does; the runner's checkout
  // runs after the next review's clone, which is
  // detected via the git rev-parse probe below).
  if (ctx.tenantRepo && !ctx.tenantCacheDir) {
    log("clone", "tenant PVC checkout", {
      tenant: ctx.tenantRepo,
      mount: ctx.repoMountPath,
      dir: paths.repoDir,
    });
    await tenantPVCFetchAndCheckout(paths.repoDir, ctx, baseRef, headSha, repoUrl, gitEnv, execFile, log);
    await runLfsScopedPull(paths.repoDir, ctx, baseRef, headSha, gitEnv, execFile, log);
    return;
  }

  // BOOP-551: the isolated checkout. The tenant PVC holds a git
  // cache the review borrows objects from, and nothing two reviews
  // of one repository share. See the receiver's repo_mode.go for the
  // mode.
  if (ctx.tenantCacheDir) {
    if (await cacheHasGitDir(ctx.tenantCacheDir, gitEnv, execFile)) {
      log("clone", "isolated checkout", {
        tenant: ctx.tenantRepo,
        cache: ctx.tenantCacheDir,
        dir: paths.repoDir,
      });
      await isolatedCheckout(ctx, deps, {
        cacheDir: ctx.tenantCacheDir,
        repoDir: paths.repoDir,
        baseRef,
        headSha,
        repoUrl,
        gitEnv,
      });
      await runLfsScopedPull(paths.repoDir, ctx, baseRef, headSha, gitEnv, execFile, log);
      return;
    }
    // The cache the init Job was supposed to populate is not there.
    // The review clones its own repository from the remote, into its
    // own directory — never into the cache, which belongs to the
    // next review. That is the plain clone below, so this case ends
    // here and the plain clone runs.
    log("clone", "shared cache empty; cloning a private repo from the remote", {
      tenant: ctx.tenantRepo,
      cache: ctx.tenantCacheDir,
      dir: paths.repoDir,
    });
  }

  log("clone", "cloning repo", { dir: paths.repoDir });
  await execFile(
    "git",
    [
      "-c", "protocol.version=2",
      "clone",
      // BOOP-111: was 50. Enough to diff, not enough to explain.
      // See REVIEW_CLONE_DEPTH for the measurements behind 200.
      "--depth", String(REVIEW_CLONE_DEPTH),
      "--no-single-branch",
      repoUrl,
      paths.repoDir,
    ],
    { env: gitEnv, timeout: 5 * 60 * 1000 },
  );

  // BOOP-6: register LFS smudge / clean filters scoped to this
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
  // every review before the BOOP-7 fallback path can fire. The
  // scoped pull's catch block already anticipates "git lfs is not
  // installed" — the install call must reach that fallback rather
  // than abort the clone. We catch ENOENT-style failures and any
  // spawn error, log a warning, and let the lfsPathsFromDiff
  // fallback below decide whether to do a full pull.
  await registerLfsFilters(paths.repoDir, gitEnv, execFile, log);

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

  // BOOP-385: the fetch above left the base in the remote-tracking
  // namespace only. Point a local ref at it so the bare base name
  // resolves for every diff and merge-base downstream. The checkout
  // detached HEAD first, so no local branch is checked out here.
  await ensureLocalBaseRef(paths.repoDir, baseRef, gitEnv, execFile, log);

  await runLfsScopedPull(paths.repoDir, ctx, baseRef, headSha, gitEnv, execFile, log);
}

// BOOP-302: the re-review delta as a range-diff over synthetic squash
// commits.
//
// A raw `previousHead...head` diff is fragile across the moves an
// author actually makes on a PR branch: a rebase rewrites every commit
// and pulls the base branch's new work into the comparison, a squash
// changes the commit count, and either can make unchanged code look
// new. PullFrog's approach (which this mirrors) builds one synthetic
// squash commit per side with `git commit-tree`:
//
//   old: tree = previousHead^{tree}, parent = merge-base(base, previousHead)
//   new: tree = head^{tree},         parent = merge-base(base, head)
//
// Neither commit gets a ref — they are unreachable objects that the
// next gc collects. `git range-diff oldBase..oldSquash
// newBase..newSquash` then compares the two *patches*, each anchored
// at its own merge-base. Base-branch commits that landed between the
// two reviews are not part of either patch, so they cannot appear in
// the delta. A pure rebase or squash leaves the two patches identical
// and the range-diff empty, which is the signal "there is nothing new
// to review" rather than "git failed".
//
// The output is a diff-of-diffs. `postProcessRangeDiff` drops the
// commit-mapping header and the Metadata block (the synthetic commits
// carry no useful message) and keeps the file and hunk headers plus
// the changed lines. Callers treat a non-empty body as "available",
// an empty body as "empty", and any git failure as "unavailable" —
// the three outcomes are deliberately distinct, because an unavailable
// delta must fall back to the raw range while an empty one must not.

export type ReviewDelta = {
  status: ReviewDeltaStatus;
  text: string;
  reason?: string;
};

// A prompt block is not the place for a whole large-PR interdiff. The
// cap is generous enough for a meaningful delta and small enough that
// the block cannot dominate four expert prompts and the narrator's.
export const REVIEW_DELTA_MAX_CHARS = 60_000;

// normalizePatchHeader strips the outer diff marker and indent from a
// file or hunk header, leaving the `##` / `@@` marker at column zero.
// It scans instead of matching: the regex with two optional groups was
// super-linear on a long header line.
function normalizePatchHeader(line: string): string {
  let i = 0;
  while (line[i] === " " || line[i] === "\t") i += 1;
  if (line[i] === "-" || line[i] === "+" || line[i] === " ") i += 1;
  while (line[i] === " " || line[i] === "\t") i += 1;
  if (line.startsWith("##", i) || line.startsWith("@@", i)) return line.slice(i);
  return line.trimStart();
}

export function postProcessRangeDiff(raw: string): string {
  const lines = String(raw).replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inMetadata = false;
  for (const line of lines) {
    if (!line.trim()) {
      if (out.length > 0) out.push("");
      continue;
    }
    // The commit-pair header ("1: abc123 ! 1: def456 subject") names
    // synthetic objects the model cannot resolve and carries no
    // review signal. The file/hunk body below it does.
    if (/^\d+:\s/.test(line)) {
      inMetadata = false;
      continue;
    }
    if (/^\s+@@ Metadata\s*$/.test(line)) {
      inMetadata = true;
      continue;
    }
    // A file section is `## <path> ##`; a hunk is `@@` or
    // `@@ -a,b +c,d @@`. Matching a bare `## ` / `@@` prefix steals
    // content lines that legitimately start with a Markdown heading or
    // a hunk marker inside a one-sided section. The trailing shapes
    // are what distinguish headers from context.
    const isFileHeader =
      /^ {4}(?:[-+] )?## .+ ##\s*$/.test(line) &&
      !/^ {4}(?:[-+] )?## Commit message ##\s*$/.test(line);
    // A hunk header has `@@` immediately after the optional outer
    // marker (`    @@` or `    -@@ f.txt: one`). A context line that
    // starts with `@@` has the inner context space first (`    - @@`),
    // so it does not match.
    // A one-sided hunk header is `    -@@` (marker immediately before
    // `@@`). A context line whose content starts with `@@` is
    // `    - @@` — the inner context space separates them.
    const isHunkHeader = /^ {4}(?:[-+]?@@)/.test(line);
    if (inMetadata) {
      // The Metadata block ends where the first file section begins.
      // `## Commit message ##` is a metadata sub-header, not a file.
      if (!isFileHeader) continue;
      inMetadata = false;
    }
    // File and hunk headers keep their own indent level; trim it so
    // the block reads as a normal patch. A one-sided section keeps
    // its file/hunk header but the outer marker is not part of the
    // path.
    if (isFileHeader || isHunkHeader) {
      out.push(normalizePatchHeader(line));
      continue;
    }
    // A diff-of-diffs line has a four-column status prefix and then
    // either a doubled marker (`-+old-added-line`) or an extra
    // alignment space. Collapse both to a normal patch marker so the
    // model reads a delta, not git's column bookkeeping.
    if (/^ {4}[-+][-+ ]/.test(line)) {
      const outer = line[4] ?? " ";
      const inner = line[5] ?? " ";
      const rest = line.slice(6);
      if (inner === "+") out.push((outer === "+" ? "+" : "-") + rest);
      else if (inner === "-") out.push((outer === "+" ? "-" : "+") + rest);
      // Inner context is unchanged code in both patches, even when
      // the surrounding file section exists on only one side. It is
      // context in the delta, not a removal.
      else out.push(" " + rest);
      continue;
    }
    if (/^ {5}/.test(line)) {
      out.push(line.slice(5));
      continue;
    }
    out.push(line.startsWith("    ") ? line.slice(4) : line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ChangedLineRange is one new-side line range the review touches.
export type ChangedLineRange = { start: number; end: number };

// ChangedHunkRange carries both sides of one unified-diff hunk (#1363):
// `base` is the old-side line range (null for pure insertions, oldCount === 0)
// and `head` is the new-side line range (null for pure deletions, newCount === 0).
export type ChangedHunkRange = {
  base: ChangedLineRange | null;
  head: ChangedLineRange | null;
};

/**
 * parseChangedHunkRanges parses `git diff --unified=0` output into
 * per-path hunk ranges carrying both old/base and new/head line
 * coordinates (#1363).
 */
export function parseChangedHunkRanges(stdout: string): Map<string, ChangedHunkRange[]> {
  const result = new Map<string, ChangedHunkRange[]>();

  let oldPath: string | null = null;
  let newPath: string | null = null;
  let isDeletedFile = false;

  // @@ -oldStart[,oldCount] +newStart[,newCount] @@
  const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  const oldHeader = /^--- a\/(.+)$/;
  const newHeader = /^\+\+\+ b\/(.+)$/;

  for (const line of stdout.split("\n")) {
    if (line.startsWith("diff --git ")) {
      oldPath = null;
      newPath = null;
      isDeletedFile = false;
      continue;
    }
    if (line === "--- /dev/null") {
      oldPath = null;
      continue;
    }
    const oldMatch = oldHeader.exec(line);
    if (oldMatch) {
      oldPath = normalizeRepoPath(oldMatch[1]!);
      continue;
    }
    if (line === "+++ /dev/null") {
      newPath = null;
      isDeletedFile = true;
      continue;
    }
    const newMatch = newHeader.exec(line);
    if (newMatch) {
      newPath = normalizeRepoPath(newMatch[1]!);
      isDeletedFile = false;
      continue;
    }
    const m = hunk.exec(line);
    if (!m) continue;
    const oldStart = Number.parseInt(m[1]!, 10);
    const oldCount = m[2] === undefined ? 1 : Number.parseInt(m[2], 10);
    const newStart = Number.parseInt(m[3]!, 10);
    const newCount = m[4] === undefined ? 1 : Number.parseInt(m[4], 10);

    const filePath = isDeletedFile ? oldPath : (newPath ?? oldPath);
    if (!filePath) continue;

    const base: ChangedLineRange | null =
      oldCount > 0 ? { start: oldStart, end: oldStart + oldCount - 1 } : null;
    const head: ChangedLineRange | null =
      !isDeletedFile && newCount > 0
        ? { start: newStart, end: newStart + newCount - 1 }
        : null;
    if (base === null && head === null) continue;

    const list = result.get(filePath) ?? [];
    list.push({ base, head });
    result.set(filePath, list);
  }
  return result;
}

/**
 * changedHunkRanges reads both old/base and new/head line ranges for
 * every hunk in `git diff --unified=0 <range>` (#1363).
 *
 * Fail-soft: empty map on any git failure, reporting via `onError`
 * when given so callers can distinguish a failed read from an empty diff.
 */
export async function changedHunkRanges(
  execFile: ExecFileLike,
  repoDir: string,
  range: string,
  onError?: (err: unknown) => void,
): Promise<Map<string, ChangedHunkRange[]>> {
  let stdout: string;
  try {
    const res = await execFile(
      "git",
      ["-c", "core.quotePath=false", "diff", "--unified=0", range],
      {
        cwd: repoDir,
        timeout: 20_000,
        maxBuffer: 4 << 20,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (typeof res?.exitCode === "number" && res.exitCode !== 0) {
      onError?.(new Error(`git diff exited with code ${res.exitCode}`));
      return new Map();
    }
    stdout = String(res?.stdout ?? "");
  } catch (err) {
    onError?.(err);
    return new Map();
  }
  return parseChangedHunkRanges(stdout);
}

// DeletedLineRange is one pure-deletion hunk or deleted-file range (BOOP-1396).
// Line numbers are old-side line coordinates from `git diff --unified=0`.
export type DeletedLineRange = Omit<PacketDeletion, "path">;

// ChangedDiffRegions separates new-side changed ranges from pure deletions
// and deleted files (BOOP-1396) so the plan covers the whole change set.
export type ChangedDiffRegions = {
  ranges: Map<string, ChangedLineRange[]>;
  deletions: Map<string, DeletedLineRange[]>;
};

/**
 * parseChangedDiffRegions parses `git diff --unified=0` output into
 * new-side changed line ranges and old-side pure-deletion / deleted-file
 * ranges (BOOP-1396).
 */
export function parseChangedDiffRegions(stdout: string): ChangedDiffRegions {
  const ranges = new Map<string, ChangedLineRange[]>();
  const deletions = new Map<string, DeletedLineRange[]>();

  let oldPath: string | null = null;
  let newPath: string | null = null;
  let isDeletedFile = false;

  // @@ -oldStart[,oldCount] +newStart[,newCount] @@
  const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  const oldHeader = /^--- a\/(.+)$/;
  const newHeader = /^\+\+\+ b\/(.+)$/;

  for (const line of stdout.split("\n")) {
    if (line.startsWith("diff --git ")) {
      oldPath = null;
      newPath = null;
      isDeletedFile = false;
      continue;
    }
    if (line === "--- /dev/null") {
      oldPath = null;
      continue;
    }
    const oldMatch = oldHeader.exec(line);
    if (oldMatch) {
      oldPath = normalizeRepoPath(oldMatch[1]!);
      continue;
    }
    if (line === "+++ /dev/null") {
      newPath = null;
      isDeletedFile = true;
      continue;
    }
    const newMatch = newHeader.exec(line);
    if (newMatch) {
      newPath = normalizeRepoPath(newMatch[1]!);
      isDeletedFile = false;
      if (!ranges.has(newPath)) ranges.set(newPath, []);
      continue;
    }
    const m = hunk.exec(line);
    if (!m) continue;
    const oldStart = Number.parseInt(m[1]!, 10);
    const oldCount = m[2] === undefined ? 1 : Number.parseInt(m[2], 10);
    const newStart = Number.parseInt(m[3]!, 10);
    const newCount = m[4] === undefined ? 1 : Number.parseInt(m[4], 10);

    if (newPath !== null && !isDeletedFile && newCount > 0) {
      ranges.get(newPath)!.push({ start: newStart, end: newStart + newCount - 1 });
      continue;
    }
    const isPureDeletionHunk = (isDeletedFile || newCount === 0) && oldCount > 0;
    if (isPureDeletionHunk) {
      const delPath = isDeletedFile ? oldPath : newPath;
      if (!delPath) continue;
      const list = deletions.get(delPath) ?? [];
      list.push({
        oldStart,
        oldEnd: oldStart + oldCount - 1,
        deletedFile: isDeletedFile,
      });
      deletions.set(delPath, list);
    }
  }
  return { ranges, deletions };
}

/**
 * changedDiffRegions returns both new-side changed line ranges and
 * old-side pure-deletion / deleted-file ranges per path (BOOP-1396).
 *
 * Fail-soft: empty maps on any git failure, reporting via `onError`
 * when given.
 */
export async function changedDiffRegions(
  execFile: ExecFileLike,
  repoDir: string,
  range: string,
  onError?: (err: unknown) => void,
): Promise<ChangedDiffRegions> {
  let stdout: string;
  try {
    const res = await execFile(
      "git",
      ["-c", "core.quotePath=false", "diff", "--unified=0", range],
      {
        cwd: repoDir,
        timeout: 20_000,
        maxBuffer: 4 << 20,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (typeof res?.exitCode === "number" && res.exitCode !== 0) {
      onError?.(new Error(`git diff exited with code ${res.exitCode}`));
      return { ranges: new Map(), deletions: new Map() };
    }
    stdout = String(res?.stdout ?? "");
  } catch (err) {
    onError?.(err);
    return { ranges: new Map(), deletions: new Map() };
  }
  return parseChangedDiffRegions(stdout);
}

/**
 * changedLineRanges returns the new-side line ranges the review
 * touches, per path.
 *
 * `git diff --unified=0` emits one hunk header per changed region
 * with no context, so the headers alone give the exact touched
 * ranges. That is what a caller needs to decide whether a change
 * OVERLAPS a location it cares about: a range recorded at lines
 * 10-14 is touched by an edit at line 12 and not by an edit at line
 * 200 of the same file, and a path-only comparison cannot tell the
 * two apart.
 *
 * Fail-soft: an empty map on any git failure. When `onError` is
 * given, the error is reported through it so the caller can
 * distinguish a failed read from a diff with no changes. A caller
 * with no ranges has no overlap to test, and "no overlap" is the
 * safe answer — showing everything would be the noisy one.
 *
 * @param onError A callback that receives the error on a failed
 *   git read. Callers that need to distinguish a failure from a
 *   no-change diff pass one.
 */
export async function changedLineRanges(
  execFile: ExecFileLike,
  repoDir: string,
  range: string,
  onError?: (err: unknown) => void,
): Promise<Map<string, ChangedLineRange[]>> {
  const { ranges } = await changedDiffRegions(execFile, repoDir, range, onError);
  return ranges;
}

/**
 * countDiffHunks counts the hunks in a diff — the regions git
 * reports as separate edits.
 *
 * `git diff --unified=0` emits one `@@` header per hunk and no
 * context lines, so the headers are the count. This is the
 * provider-reported size the model routing needs: a hunk count
 * costs one local git call, and no tokenizer ever runs over the
 * diff.
 *
 * The count is `number | null`, and null means "not measured". A
 * failed count must not read as zero: zero satisfies every
 * band's hunk limit, so a diff whose count failed would land in
 * the cheapest band — the opposite of what a failure should do.
 * A caller that cannot measure the size has no size to route on.
 */
export async function countDiffHunks(
  execFile: ExecFileLike,
  repoDir: string,
  range: string,
): Promise<number | null> {
  if (typeof range !== "string" || range.length === 0 || range.startsWith("-")) return null;
  let stdout: string;
  try {
    const res = await execFile(
      "git",
      ["-c", "core.quotePath=false", "diff", "--unified=0", range],
      {
        cwd: repoDir,
        timeout: 20_000,
        maxBuffer: 4 << 20,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (typeof res?.exitCode === "number" && res.exitCode !== 0) return null;
    stdout = String(res?.stdout ?? "");
  } catch {
    return null;
  }
  let hunks = 0;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("@@ ")) hunks++;
  }
  return hunks;
}

/**
 * normalizeRepoPath strips the leading "./" and the trailing slash
 * so two spellings of the same repository path compare equal. The
 * diff reports "src/lib/foo.ts"; a selection result or a
 * hand-written config can carry "./src/lib/foo.ts", and without
 * this the comparison is exact string equality and one spelling
 * silently misses.
 */
export function normalizeRepoPath(path: string): string {
  let p = (path || "").trim();
  while (p.startsWith("./")) p = p.slice(2);
  while (p.startsWith("/")) p = p.slice(1);
  return stripTrailingChars(p, "/");
}

// reviewDelta computes the range-diff described above. It is
// fail-soft and never throws: the caller is mid-re-review and a
// missing delta must degrade to the raw range, not fail the run.
export async function reviewDelta(
  ctx: Pick<
    Ctx,
    "repoDir" | "prBaseRef" | "prHeadSha" | "previousHeadSha" | "checkpointAllowsNarrowing"
  >,
  execFile: ExecFileLike,
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Promise<ReviewDelta> {
  if (ctx.checkpointAllowsNarrowing !== true) {
    return { status: "unavailable", text: "", reason: "narrowing not permitted" };
  }
  const previous = ctx.previousHeadSha;
  if (!previous) {
    return { status: "unavailable", text: "", reason: "no previous head" };
  }
  if (!ctx.repoDir) {
    return { status: "unavailable", text: "", reason: "no repo directory" };
  }
  let baseRef: string;
  let prevSafe: string;
  let headSafe: string;
  try {
    baseRef = assertSafeRef("PR_BASE_REF", ctx.prBaseRef);
    prevSafe = assertSafeSha("PR_PREVIOUS_HEAD_SHA", previous);
    headSafe = assertSafeSha("PR_HEAD_SHA", ctx.prHeadSha);
  } catch (err) {
    return {
      status: "unavailable",
      text: "",
      reason: `unsafe coordinate: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const git = async (args: string[]): Promise<string> => {
    const { stdout } = await execFile("git", args, {
      cwd: ctx.repoDir,
      // Same isolation as cloneRepo: the host's system gitconfig must
      // not influence object creation or the range walk. These
      // commands need no credentials, so an empty global config is
      // enough.
      env: {
        ...gitEnvNoPrompt(),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      maxBuffer: 8 << 20,
      timeout: 60_000,
    });
    return String(stdout ?? "");
  };
  try {
    const oldBase = (await git(["merge-base", baseRef, prevSafe])).trim();
    const newBase = (await git(["merge-base", baseRef, headSafe])).trim();
    if (!oldBase || !newBase) {
      return { status: "unavailable", text: "", reason: "merge-base unresolved" };
    }
    const oldTree = (await git(["rev-parse", `${prevSafe}^{tree}`])).trim();
    const newTree = (await git(["rev-parse", `${headSafe}^{tree}`])).trim();
    if (!oldTree || !newTree) {
      return { status: "unavailable", text: "", reason: "tree unresolved" };
    }
    // Same subject on both sides: range-diff pairs commits by patch
    // similarity, and a differing message can make two near-identical
    // patches look unrelated on a small PR. The identity is pinned
    // with -c so a runner pod with no gitconfig can still create the
    // object (commit-tree refuses without an author).
    const identity = [
      "-c",
      "user.name=boop-runner",
      "-c",
      "user.email=boop-runner@localhost",
      "commit-tree",
    ];
    const oldSquash = (
      await git([...identity, oldTree, "-p", oldBase, "-m", "boop-range-diff"])
    ).trim();
    const newSquash = (
      await git([...identity, newTree, "-p", newBase, "-m", "boop-range-diff"])
    ).trim();
    if (!oldSquash || !newSquash) {
      return { status: "unavailable", text: "", reason: "synthetic commit unresolved" };
    }
    const raw = await git([
      "range-diff",
      "--no-color",
      // There is exactly one commit per side, and a small PR's patch
      // can change enough that the default 60% creation factor calls
      // the two sides unrelated (a one-line edit in a three-line
      // patch). Forcing the pairing is the point: the pair is known.
      "--creation-factor=999",
      `${oldBase}..${oldSquash}`,
      `${newBase}..${newSquash}`,
    ]);
    const text = postProcessRangeDiff(raw);
    if (text.trim() === "") {
      // An empty range-diff is a real answer: the two patches are
      // identical (rebase/squash only). It is NOT "git failed".
      return { status: "empty", text: "" };
    }
    if (text.length > REVIEW_DELTA_MAX_CHARS) {
      return {
        status: "available",
        text:
          text.slice(0, REVIEW_DELTA_MAX_CHARS) +
          "\n… (range-diff truncated; use the review range for the full delta)",
      };
    }
    return { status: "available", text };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log?.("checkpoint", "range-diff unavailable; falling back to the review range", {
      err: reason,
    });
    return { status: "unavailable", text: "", reason };
  }
}

// tenantPVCFetchAndCheckout is the BOOP-15 cached path.
// Skits the rm + mkdir + clone + lfs-install, then runs:
//   1. `git rev-parse --git-dir` to detect the empty-PVC
//      case (the BOOP-14 init Job did not populate the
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
  repoUrl: string,
  gitEnv: NodeJS.ProcessEnv,
  execFile: ExecFileLike,
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Promise<void> {
  // Empty-PVC detection. `git rev-parse --git-dir` is the
  // cheapest probe — it succeeds when .git exists (the
  // BOOP-14 init Job populated the PVC) and throws when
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
        repoUrl,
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
      // BOOP-6 B-1 fallback: missing git-lfs is a
      // non-fatal condition; the LFS scoped pull has
      // its own try/catch for the same reason.
    }
    // A full clone fetches branch tips and their reachable
    // history only, so a PR head SHA that is no longer (or not
    // yet) any branch's tip is absent from the clone — the
    // #1540/#1460/#1461 cannot-scope runs. The base is not the
    // problem: the clone creates the default branch locally and
    // ensureLocalBaseRef below covers a non-default base. The
    // head has to be fetched by name, the way the plain clone
    // path fetches it, and checked out, the way both other
    // paths check it out: `--no-checkout` above leaves an
    // empty working tree on the default branch.
    log("clone", "fetching PR head SHA into the fallback clone", {
      dir: repoDir,
      head: headSha,
    });
    await execFile(
      "git",
      ["fetch", "--no-tags", "origin", "--", headSha],
      { env: gitEnv, cwd: repoDir, timeout: 5 * 60 * 1000 },
    );
    log("clone", "checking out head SHA on boop-review branch", {
      dir: repoDir,
      sha: headSha,
    });
    await execFile(
      "git",
      ["checkout", "-B", "boop-review", headSha],
      { env: gitEnv, cwd: repoDir, timeout: 60_000 },
    );
    // BOOP-385: the fallback clone is a full clone, so every
    // remote-tracking ref is already there — but the base still
    // has no local ref unless it is the default branch, so the
    // bare name may still not resolve. The helper skips the
    // write when the bare name already resolves. It runs after
    // the checkout above, so the checked-out `boop-review`
    // branch is never the branch the helper would move.
    await ensureLocalBaseRef(repoDir, baseRef, gitEnv, execFile, log);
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
      repoUrl,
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

  // BOOP-385: the refspec above deliberately keeps the base in the
  // remote-tracking namespace, so the bare base name still does not
  // resolve. Point a local ref at it for the same reason the
  // fresh-clone path does. The working tree sits on the runner's own
  // `boop-review` branch here, and the helper leaves the checked-out
  // branch alone.
  await ensureLocalBaseRef(repoDir, baseRef, gitEnv, execFile, log);
}

// isolatedCheckout is the BOOP-551 checkout path: every review
// gets its own git directory and its own working tree, so two
// reviews of one repository never touch the same files.
//
// The tenant PVC holds a shared git cache. It is not a working
// tree any more: the review fetches the pull request's head INTO
// the cache and then clones its own repository that borrows the
// cache's objects through git's alternates. The clone owns its
// config, its index, its refs and its object store; the cache
// contributes only read-only objects.
//
// Two properties make the shared cache safe to write to:
//
//   - The refresh fetches by SHA, not by ref. A fetch of a raw
//     object name writes the objects and FETCH_HEAD and creates
//     no ref, so there is no ref to lock. `--no-write-fetch-head`
//     removes even that scratch file.
//   - Objects are content-addressed and written atomically, so two
//     concurrent refreshes of the same or different heads write
//     disjoint bytes. Eight concurrent fetches into one cache were
//     measured clean under `git fsck`.
//
// The borrow is live rather than a snapshot: a private clone
// resolves an object the cache gained after the clone was made.
// That is what lets the refresh and the clone run in either order.
//
// The cache is read-only to the review after the refresh. The
// private clone's `git checkout`, `git add`, `git commit` and
// `git push` all land in the private tree, so the auto-fix path's
// `git reset --hard` and `git clean -fd` cannot destroy another
// review's checkout.
export async function isolatedCheckout(
  ctx: Ctx,
  deps: CloneRepoDeps,
  opts: {
    cacheDir: string;
    repoDir: string;
    baseRef: string;
    headSha: string;
    repoUrl: string;
    gitEnv: NodeJS.ProcessEnv;
  },
): Promise<void> {
  const { execFile, log } = deps;
  const { cacheDir, repoDir, baseRef, headSha, repoUrl, gitEnv } = opts;

  // Refresh the cache with the pull request's head. A failure here
  // is not fatal: the private clone fetches the head itself below.
  // The fetch writes only objects, so it needs no lock.
  log("clone", "refreshing the shared cache with the pull request head", {
    tenant: ctx.tenantRepo,
    cache: cacheDir,
    sha: headSha,
  });
  try {
    await execFile(
      "git",
      [
        "-c",
        "protocol.version=2",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "origin",
        "--",
        headSha,
      ],
      { env: gitEnv, cwd: cacheDir, timeout: 5 * 60 * 1000 },
    );
  } catch (err) {
    log("clone", "shared cache refresh failed; the private clone will fetch the head", {
      tenant: ctx.tenantRepo,
      cache: cacheDir,
      err: String(err instanceof Error ? err.message : err),
    });
  }

  // The private clone. `--reference` makes the clone borrow the
  // cache's objects instead of downloading them: the clone's own
  // object store stays empty and every object it reads comes from
  // the cache. `--no-checkout` keeps the working tree empty until
  // the head is checked out below.
  log("clone", "cloning a private repo that borrows the shared cache", {
    tenant: ctx.tenantRepo,
    cache: cacheDir,
    dir: repoDir,
  });
  await execFile(
    "git",
    [
      "-c",
      "protocol.version=2",
      "clone",
      "--reference",
      cacheDir,
      "--no-checkout",
      repoUrl,
      repoDir,
    ],
    { env: gitEnv, timeout: 5 * 60 * 1000 },
  );

  // The head is normally already visible through the borrow. It is
  // not when the cache refresh failed, or when the head lives in a
  // fork whose objects the cache never had, so the private clone
  // fetches it itself — into its own object store, which is
  // private and needs no lock.
  if (!(await headIsVisible(repoDir, headSha, gitEnv, execFile))) {
    log("clone", "head not visible through the cache; fetching it into the private clone", {
      dir: repoDir,
      sha: headSha,
    });
    await execFile(
      "git",
      [
        "-c",
        "protocol.version=2",
        "fetch",
        "--no-tags",
        "origin",
        "--",
        headSha,
      ],
      { env: gitEnv, cwd: repoDir, timeout: 5 * 60 * 1000 },
    );
  }

  await registerLfsFilters(repoDir, gitEnv, execFile, log);
  await checkoutHead(repoDir, headSha, gitEnv, execFile);
  await ensureLocalBaseRef(repoDir, baseRef, gitEnv, execFile, log);
}

// cacheHasGitDir reports whether the shared cache holds a git
// directory. A repository whose init Job has not run yet answers
// false, and the review falls back to a private clone of its own.
export async function cacheHasGitDir(
  cacheDir: string,
  gitEnv: NodeJS.ProcessEnv,
  execFile: ExecFileLike,
): Promise<boolean> {
  try {
    await execFile(
      "git",
      ["rev-parse", "--git-dir"],
      { env: gitEnv, cwd: cacheDir, timeout: 10_000 },
    );
    return true;
  } catch {
    return false;
  }
}

// registerLfsFilters wires the LFS smudge and clean filters into
// the clone's own config. `--local` writes the repo-local config
// instead of the system or global one, so the filters cannot leak
// into another review's clone.
//
// The runtime image does not ship git-lfs (the Dockerfile installs
// `ca-certificates git libffi8 libssl3 zlib1g` and nothing else),
// so the install exits with "git: 'lfs' is not a git command". That
// is a warning, not a failure: the scoped pull below has its own
// fallback, and a repository without LFS objects does not need the
// filters at all.
async function registerLfsFilters(
  repoDir: string,
  gitEnv: NodeJS.ProcessEnv,
  execFile: ExecFileLike,
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Promise<void> {
  log("clone", "registering LFS filters (--local)", { dir: repoDir });
  try {
    await execFile(
      "git",
      ["lfs", "install", "--local"],
      { env: gitEnv, cwd: repoDir, timeout: 60_000 },
    );
  } catch (err) {
    log("clone", "git lfs install --local failed (git-lfs likely missing); proceeding without LFS filters", {
      dir: repoDir,
      err: String(err instanceof Error ? err.message : err),
    });
  }
}

// checkoutHead points the private tree at the pull request's head.
// The branch is the review's own: nothing else can move it.
async function checkoutHead(
  repoDir: string,
  headSha: string,
  gitEnv: NodeJS.ProcessEnv,
  execFile: ExecFileLike,
): Promise<void> {
  await execFile(
    "git",
    ["checkout", "-B", "boop-review", headSha],
    { env: gitEnv, cwd: repoDir, timeout: 60_000 },
  );
}

// headIsVisible reports whether the private clone can already
// resolve the head, which it can when the shared cache holds it.
async function headIsVisible(
  repoDir: string,
  headSha: string,
  gitEnv: NodeJS.ProcessEnv,
  execFile: ExecFileLike,
): Promise<boolean> {
  try {
    await execFile(
      "git",
      ["cat-file", "-e", headSha],
      { env: gitEnv, cwd: repoDir, timeout: 30_000 },
    );
    return true;
  } catch {
    return false;
  }
}

// runLfsScopedPull is the shared BOOP-7 scoped-pull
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
  // BOOP-7: scope the LFS pull to the diff's LFS paths. The
  // full pull from BOOP-6 wastes bandwidth on every review —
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
