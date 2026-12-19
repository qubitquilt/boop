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
// filters (production's scoped pull is BOOP-7), so LFS paths
// stay pointer files exactly as before.
//
// Depth: the store is fetched at LOCAL_CLONE_DEPTH, not
// --depth=1. A depth-1 fetch makes the fetched commit a
// SHALLOW ROOT: git records it in the store's `shallow` file and
// treats its parents as absent. Two shallow roots have no merge
// base, so `git diff <base>...<head>` fails with "no merge base"
// and every diff-dependent stage degrades. The review then falls
// back to a two-dot range, which compares TREES directly and
// silently widens the scope to everything that differs between
// the two tips — on a 2026-10-21 review of a 14-file PR that
// put 10,801 files in scope. LOCAL_CLONE_DEPTH IS the production
// clone depth — REVIEW_CLONE_DEPTH, imported, not a second 200 —
// so the local path resolves the same merge base the pod does and
// retuning one side cannot silently diverge from the other.
//
// Concurrency: `git worktree add` and `git fetch` take locks in
// the shared store, and this store's fetch also writes the store's
// CONFIG file — every `--filter=blob:none` fetch records a promisor
// remote there. Two concurrent reviews of the SAME repository
// therefore race on the store's own files, and the loser fails.
//
// The lock is a file beside the store (store-lock.ts), and every
// store-mutating step here takes it: the ensureSharedRepo, the
// fetchSha, the fetchRef, the bindRef, the deepenSha, the
// addWorktree and the pruneWorktree. It is a FILE lock because two
// `boop-local review` invocations are two processes, and the
// in-process keyed lock cannot see the other one.
//
// The review itself runs outside the lock: it reads the worktree and
// takes minutes, and holding the store for that long would serialise
// the very reviews this makes concurrent. Two reviews of one
// repository therefore overlap — each with its own working tree.
//
// The bench loop (scripts/bench-local.ts) keeps its own stores under
// $BOOP_HOME/bench/repos and its own keyed per-store lock
// (scripts/concurrency.ts) for the steps this module does not own:
// its own fetches. review-all stays sequential — the OpenRouter
// in-flight budget, not the store, is what bounds it.

import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";

import { REVIEW_CLONE_DEPTH } from "../src/lib/git.ts";
import { withStoreLock } from "./store-lock.ts";

const execFile = promisify(execFileCb);

export type SharedRepoResult = "created" | "existing";

// LOCAL_CLONE_DEPTH is how much history a fetch into the store
// brings. It must be > 1: a depth-1 fetch grafts the fetched
// commit and severs the merge base (see the header). It is the
// production clone depth (REVIEW_CLONE_DEPTH), imported rather
// than re-typed: a second hand-written 200 would diverge silently
// the first time either side is retuned.
export const LOCAL_CLONE_DEPTH = REVIEW_CLONE_DEPTH;

// Git env for every review-side git operation. GIT_LFS_SKIP_SMUDGE
// is the whole point for LFS-heavy repos: an operator's global
// gitconfig often registers the lfs filters (with required=true),
// so an unguarded checkout smudges every LFS-tracked file — a
// 15 GB LFS monorepo materializes ~10 GB per review worktree.
// Local reviews read diffs + source; LFS paths stay as pointer
// files (production's scoped pull is BOOP-7, K8s path only).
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
  // The store is created under its lock: two reviews of the same
  // repository would otherwise both find it missing, both clone it,
  // and the second one's rename would delete the first one's fresh
  // store from under it.
  return withStoreLock(cachePath, () => ensureSharedRepoLocked(remote, cachePath));
}

async function ensureSharedRepoLocked(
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
export async function hasSha(gitDir: string, sha: string): Promise<boolean> {
  try {
    await execFile("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd: gitDir,
      maxBuffer: 1 << 22,
      env: { ...gitEnvNoLfs(), GIT_NO_LAZY_FETCH: "1" },
    });
    return true;
  } catch {
    return false;
  }
}

// isShallowRoot reports whether a commit is recorded as a shallow
// boundary in the store.
//
// "Cached" has to mean "cached WITH its history". A depth-1 fetch
// leaves the commit in the object store but records it in the
// `shallow` file, and git then treats its parents as absent — the
// commit is present while its ancestry is not, so the merge base
// is unreachable. A presence-only probe would skip the repair
// fetch and leave the store broken: the review would keep
// reporting "no merge base" for a head the store already had.
async function isShallowRoot(gitDir: string, sha: string): Promise<boolean> {
  try {
    // Resolve the shallow file the way git does, not by joining the
    // git dir: for a linked worktree the shallow file lives in the
    // worktree's own git dir (or the common dir, by git version),
    // and reading `<gitDir>/shallow` missed it — every commit then
    // reported complete history, and a shallow head skipped the
    // repair fetch it needed. `--git-path` resolves the right file
    // from either place. The path comes back relative to the git
    // dir, or absolute for some layouts.
    const rel = (await git(gitDir, ["rev-parse", "--git-path", "shallow"])).trim();
    if (!rel) return false;
    const shallowPath = path.isAbsolute(rel) ? rel : path.resolve(gitDir, rel);
    const body = await fs.readFile(shallowPath, "utf8");
    return body.split("\n").some((line) => line.trim() === sha);
  } catch (err) {
    // A missing shallow file means complete history — the common case,
    // and not worth a line. Any other failure (an unreadable file, a
    // git dir the probe cannot resolve) leaves the question unanswered,
    // and the presence-only check that follows would hide it, so say
    // so instead of silently answering "complete".
    const code = (err as { code?: string })?.code;
    if (code !== "ENOENT") {
      console.warn(
        `[repo-cache] shallow probe failed for ${sha.slice(0, 12)} in ${gitDir}; treating history as complete`,
        err instanceof Error ? err.message.split("\n")[0] : err,
      );
    }
    return false;
  }
}

export type FetchShaResult = "cached" | "fetched";

// Fetch a commit into the store only when missing. Repeated
// reviews of the same repo skip straight to "cached".
//
// The depth is LOCAL_CLONE_DEPTH, not 1: see the header. A
// depth-1 fetch makes the commit a shallow root and the merge
// base unreachable.
export async function fetchSha(
  gitDir: string,
  remote: string,
  sha: string,
  depth: number = LOCAL_CLONE_DEPTH,
): Promise<FetchShaResult> {
  // The fetch writes the store's config file - every
  // `--filter=blob:none` fetch records a promisor remote there - so
  // two concurrent fetches into one store collide and one of them
  // fails. The lock serialises them.
  return withStoreLock(gitDir, () => fetchShaLocked(gitDir, remote, sha, depth));
}

async function fetchShaLocked(
  gitDir: string,
  remote: string,
  sha: string,
  depth: number,
): Promise<FetchShaResult> {
  if ((await hasSha(gitDir, sha)) && !(await isShallowRoot(gitDir, sha))) {
    return "cached";
  }
  try {
    await git(gitDir, [
      "fetch",
      `--depth=${depth}`,
      "--filter=blob:none",
      remote,
      sha,
    ]);
  } catch (err) {
    throw new Error(
      `fetch of ${sha.slice(0, 12)} into ${gitDir} failed: ${err instanceof Error ? err.message.split("\n")[0] : err}`,
    );
  }
  if (!(await hasSha(gitDir, sha))) {
    throw new Error(`fetch of ${sha.slice(0, 12)} did not land the commit (fork PR? the head must exist on ${remote})`);
  }
  return "fetched";
}

// Fetch a BRANCH REF into a git dir, and make its bare name
// resolve.
//
// Fetching the ref name (not only the base SHA) is what brings
// the base's ANCESTRY in: a SHA-only fetch lands one commit with
// no history, and a merge base needs the history.
//
// The fetch lands in the remote-tracking namespace, never in
// `refs/heads/<ref>` directly. Git refuses to fetch into the
// branch the working tree has checked out — "refusing to fetch
// into branch 'refs/heads/main' checked out at ..." — and a
// per-PR clone has its default branch checked out. The
// remote-tracking ref is the fetch's landing zone; the bare name
// is bound to it afterwards, which `update-ref` allows because it
// does not carry the checked-out-branch guard.
//
// The explicit refspec is required because the bare store has no
// `remote.origin.fetch` refspec — without it git writes
// FETCH_HEAD only and no ref moves.
export async function fetchRef(
  gitDir: string,
  remote: string,
  ref: string,
  depth: number = LOCAL_CLONE_DEPTH,
): Promise<void> {
  // The fetch writes the store's config file, and the update-ref
  // after it writes the store's refs. Both are shared state.
  await withStoreLock(gitDir, () => fetchRefLocked(gitDir, remote, ref, depth));
}

async function fetchRefLocked(
  gitDir: string,
  remote: string,
  ref: string,
  depth: number,
): Promise<void> {
  await git(gitDir, [
    "fetch",
    `--depth=${depth}`,
    "--filter=blob:none",
    remote,
    `+refs/heads/${ref}:refs/remotes/origin/${ref}`,
  ]);
  // The runner's diff range resolves the bare base name
  // (PR_BASE_REF), and a bare name resolves against refs/heads/
  // first — so point it at what just landed.
  const sha = (
    await git(gitDir, ["rev-parse", `refs/remotes/origin/${ref}`])
  ).trim();
  await git(gitDir, ["update-ref", `refs/heads/${ref}`, sha]);
}

// Bind a ref to a specific commit — the PR's base SHA.
//
// The shared store's `refs/heads/<baseRef>` mirrors whatever the
// remote had when the store was created, and that tip goes stale:
// on 2026-10-21 the store's `develop` was still at 2026-09-04
// while the PR's base was 2026-10-16. A stale tip is not wrong
// on its own — it is an ANCESTOR of the PR's base, so the
// three-dot range still resolves — but it widens the diff to
// everything that landed on the base branch in between: 10,801
// files for a 14-file PR.
//
// Binding the ref to the PR's base SHA — the value GitHub
// reports for the PR — anchors the range on the exact commit the
// PR was opened against.
//
// This mirrors production's `ensureBaseRef` (src/lib/git.ts),
// which does the same `update-ref` after the clone. The local
// path needs it too because local mode stubs the runner's
// cloneRepo, so production's helper never runs.
export async function bindRef(
  gitDir: string,
  ref: string,
  sha: string,
): Promise<void> {
  // The ref lives in the store, and the store is shared.
  await withStoreLock(gitDir, () => bindRefLocked(gitDir, ref, sha));
}

async function bindRefLocked(gitDir: string, ref: string, sha: string): Promise<void> {
  await git(gitDir, ["update-ref", `refs/heads/${ref}`, sha]);
}

// deepenSha extends the store's history for a commit. The first
// fetch at LOCAL_CLONE_DEPTH covers the realistic fork points;
// this is the retry for the ones it does not (a long-lived
// branch that fell far behind its base).
export async function deepenSha(
  gitDir: string,
  remote: string,
  sha: string,
  depth: number,
): Promise<void> {
  // The fetch writes the store's config file, so it takes the lock.
  await withStoreLock(gitDir, () => deepenShaLocked(gitDir, remote, sha, depth));
}

async function deepenShaLocked(
  gitDir: string,
  remote: string,
  sha: string,
  depth: number,
): Promise<void> {
  await git(gitDir, [
    "fetch",
    `--depth=${depth}`,
    "--filter=blob:none",
    remote,
    sha,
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
  // The prune and the add are one step under the lock: a prune that
  // ran while another review was adding its worktree could drop the
  // registration the other review is about to use.
  return withStoreLock(cachePath, () => addWorktreeLocked(cachePath, sha, worktreePath));
}

async function addWorktreeLocked(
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
  // The prune writes the store's worktree registrations.
  await withStoreLock(cachePath, () => pruneWorktreeLocked(cachePath));
}

async function pruneWorktreeLocked(cachePath: string): Promise<void> {
  try {
    await git(cachePath, ["worktree", "prune"]);
  } catch {
    // Bookkeeping only; ignore.
  }
}
