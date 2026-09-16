// Shared repo cache for local reviews (`bun run review`).
//
// Reviewing 20 PRs of the same repo with the per-PR
// `git clone --depth=1 --filter=blob:none` re-transfers the head
// tree (plus the base ref) 20 times and materializes 20 full
// checkouts of the same objects. For a 15 GB-LFS monorepo the
// non-LFS tree alone makes each clone cost minutes.
//
// Convention (paths.ts): the object store lives once per repo at
//   $BOOP_HOME/repos/<org>-<repo>/
// as a bare, partial (`--filter=blob:none`) clone. Each review's
// workdir/repo becomes a `git worktree` of that store:
//   - zero network cost for objects already fetched (the 2nd…
//     20th review of a batch re-fetch only their new SHAs)
//   - worktrees share the object store, so base+head fetches
//     accumulate across runs and the artifact diff's merge-base
//     lookups get cheaper over time
//   - a wiped workdir (--rerun-full) leaves a stale worktree
//     registration; `worktree prune` before `add` clears it
//
// LFS is untouched: local reviews never registered smudge
// filters (production's scoped pull is BOOP-201), so LFS paths
// stay pointer files exactly as before.
//
// Concurrency: `git worktree add` and `git fetch` take locks in
// the shared store. The review-all batch runs sequentially, so
// this is safe today; parallelizing reviews of the SAME repo
// needs a per-store lock (not implemented — fail loudly instead
// of racing git's index.lock).

import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";

const execFile = promisify(execFileCb);

export type SharedRepoResult = "created" | "existing";

// Git env for every review-side git operation. GIT_LFS_SKIP_SMUDGE
// is the whole point for LFS-heavy repos: an operator's global
// gitconfig often registers the lfs filters (with required=true),
// so an unguarded checkout smudges every LFS-tracked file — a
// 15 GB LFS monorepo materializes ~10 GB per review worktree.
// Local reviews read diffs + source; LFS paths stay as pointer
// files (production's scoped pull is BOOP-201, K8s path only).
// BOOP_LFS_SKIP_SMUDGE=0 restores smudging for the rare case an
// operator wants real binaries in the worktree.
export function gitEnvNoLfs(): NodeJS.ProcessEnv {
  const skip = process.env.BOOP_LFS_SKIP_SMUDGE !== "0";
  return {
    ...process.env,
    ...(skip ? { GIT_LFS_SKIP_SMUDGE: "1" } : {}),
  };
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    maxBuffer: 1 << 22,
    env: gitEnvNoLfs(),
  });
  return stdout;
}

// Idempotently ensure the bare partial clone exists at cachePath.
export async function ensureSharedRepo(
  remote: string,
  cachePath: string,
): Promise<SharedRepoResult> {
  // A non-bare leftover (e.g. a previous cache layout) would
  // confuse worktree admin — refuse rather than nest.
  try {
    await fs.access(path.join(cachePath, ".git"));
    throw new Error(
      `repo cache path ${cachePath} contains a non-bare clone (.git dir); remove it or set BOOP_REPO_CACHE=0`,
    );
  } catch (err) {
    if (err instanceof Error && err.message.includes("non-bare clone")) throw err;
  }
  // Bare repos have a HEAD file at the root and no .git subdir.
  try {
    const st = await fs.stat(path.join(cachePath, "HEAD"));
    if (st.isFile()) return "existing";
  } catch {
    // Not there yet — or a partial/interrupted clone (a ^C'd
    // clone leaves a dir without HEAD, which would otherwise
    // fail every future attempt with "destination path exists").
    // Wipe the wreckage and re-clone.
    await fs.rm(cachePath, { recursive: true, force: true });
  }
  await fs.mkdir(path.dirname(cachePath), { recursive: true });
  // Clone into a temp dir and rename so an interrupted clone
  // never leaves a half-built store at the canonical path.
  const tmpPath = `${cachePath}.tmp-${process.pid}`;
  try {
    await fs.rm(tmpPath, { recursive: true, force: true });
    await git(process.cwd(), [
      "-c", "protocol.version=2",
      "clone",
      "--bare",
      "--filter=blob:none",
      remote,
      tmpPath,
    ]);
    await fs.rm(cachePath, { recursive: true, force: true });
    await fs.rename(tmpPath, cachePath);
  } catch (err) {
    await fs.rm(tmpPath, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return "created";
}

// Is <sha>^{commit} present in the store? The probe MUST set
// GIT_NO_LAZY_FETCH: a --filter=blob:none clone is a promisor
// repo, and without the flag cat-file would lazily fetch the
// missing object from the remote mid-probe — making every SHA
// look cached and defeating the incremental fetch entirely.
export async function hasSha(cachePath: string, sha: string): Promise<boolean> {
  try {
    await execFile("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd: cachePath,
      maxBuffer: 1 << 22,
      env: { ...gitEnvNoLfs(), GIT_NO_LAZY_FETCH: "1" },
    });
    return true;
  } catch {
    return false;
  }
}

export type FetchShaResult = "cached" | "fetched";

// Fetch a commit into the store only when missing. Repeated
// reviews of the same repo skip straight to "cached".
export async function fetchSha(
  cachePath: string,
  remote: string,
  sha: string,
): Promise<FetchShaResult> {
  if (await hasSha(cachePath, sha)) return "cached";
  try {
    await git(cachePath, [
      "fetch",
      "--depth=1",
      "--filter=blob:none",
      remote,
      sha,
    ]);
  } catch (err) {
    throw new Error(
      `fetch of ${sha.slice(0, 12)} into ${cachePath} failed: ${err instanceof Error ? err.message.split("\n")[0] : err}`,
    );
  }
  if (!(await hasSha(cachePath, sha))) {
    throw new Error(`fetch of ${sha.slice(0, 12)} did not land the commit (fork PR? the head must exist on ${remote})`);
  }
  return "fetched";
}

export async function fetchRef(
  cachePath: string,
  remote: string,
  ref: string,
): Promise<void> {
  await git(cachePath, [
    "fetch",
    "--depth=1",
    "--filter=blob:none",
    remote,
    ref,
  ]);
}

// Materialize <sha> at worktreePath as a detached worktree of the
// shared store. Reuses an existing worktree already at <sha>
// (idempotent re-run), prunes stale registrations first, and
// forces the checkout so a dirty tree from a crashed run resets.
export async function addWorktree(
  cachePath: string,
  sha: string,
  worktreePath: string,
): Promise<"added" | "reused"> {
  await git(cachePath, ["worktree", "prune"]);
  try {
    const head = (await git(worktreePath, ["rev-parse", "HEAD"])).trim();
    if (head === sha) return "reused";
  } catch {
    // No worktree (yet) at the path.
  }
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  await git(cachePath, [
    "worktree",
    "add",
    "--detach",
    "--force",
    worktreePath,
    sha,
  ]);
  // Partial clones don't always materialize blobs on checkout;
  // same belt-and-suspenders as the per-PR clone path.
  try {
    await git(worktreePath, ["checkout-index", "-a", "-f"]);
  } catch {
    // Older git; `git show HEAD:path` reads don't need the tree.
  }
  return "added";
}

// pruneWorktree clears a worktree's registration from the shared
// store AFTER the worktree directory was deleted. `worktree prune`
// drops every stale registration; without it the store's
// .git/worktrees metadata accumulates one dead entry per deleted
// review workdir. Non-fatal on failure (prune is bookkeeping — a
// failed call costs a stale entry, not a broken store).
export async function pruneWorktree(cachePath: string): Promise<void> {
  try {
    await git(cachePath, ["worktree", "prune"]);
  } catch {
    // Bookkeeping only; ignore.
  }
}
