// Tests for the shared repo cache (scripts/repo-cache.ts).
//
// Uses real git against a tiny fixture repo: a source repo with
// two commits is the "remote"; ensureSharedRepo bare-clones it,
// fetchSha pickles new SHAs into the store, and addWorktree
// materializes detached worktrees that survive a wipe + prune.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ensureSharedRepo,
  hasSha,
  fetchSha,
  fetchRef,
  bindRef,
  addWorktree,
  LOCAL_CLONE_DEPTH,
} from "./repo-cache.ts";
import { repoCachePath } from "./paths.ts";

const execFile = promisify(execFileCb);
const run = (cwd: string, ...args: string[]) => execFile("git", args, { cwd });

async function tmp(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `boop-cache-${prefix}-`));
}

// A source repo with one commit on main. allowAnySHA1InWant
// mirrors GitHub's server config — fetchSha() fetches by raw SHA,
// which a stock local uploadpack refuses to serve.
async function makeSourceRepo(): Promise<{ dir: string; sha1: string }> {
  const dir = await tmp("src");
  await run(dir, "init", "--initial-branch=main");
  await run(dir, "config", "user.email", "t@t");
  await run(dir, "config", "user.name", "t");
  await run(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  await fs.writeFile(path.join(dir, "a.txt"), "hello\n");
  await run(dir, "add", ".");
  await run(dir, "commit", "-m", "c1");
  const { stdout } = await run(dir, "rev-parse", "HEAD");
  return { dir, sha1: stdout.trim() };
}

test("ensureSharedRepo: creates a bare partial clone once, then reports existing", async () => {
  const src = await makeSourceRepo();
  const cache = path.join(await tmp("store"), "acme-demo");
  assert.equal(await ensureSharedRepo(src.dir, cache), "created");
  const st = await fs.stat(path.join(cache, "HEAD"));
  assert.ok(st.isFile(), "bare repo has HEAD at the root");
  assert.equal(await ensureSharedRepo(src.dir, cache), "existing");
  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});

test("ensureSharedRepo: refuses a non-bare leftover at the cache path", async () => {
  const src = await makeSourceRepo();
  const cache = path.join(await tmp("leftover"), "acme-demo");
  await execFile("git", ["clone", src.dir, cache]);
  await assert.rejects(
    () => ensureSharedRepo(src.dir, cache),
    /non-bare clone/,
  );
  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});

test("fetchSha: fetched on first sight, cached afterwards, errors on unknown sha", async () => {
  const src = await makeSourceRepo();
  const cache = path.join(await tmp("fetch"), "acme-demo");
  await ensureSharedRepo(src.dir, cache);
  // The bare clone ships every commit (blob:none excludes history
  // BLOBS, not commits) — the initial sha is already cached.
  assert.equal(await fetchSha(cache, src.dir, src.sha1), "cached");

  // A NEW commit (a new PR head) is unknown until fetched — the
  // incremental cost every subsequent review of the repo pays.
  await fs.writeFile(path.join(src.dir, "b.txt"), "world\n");
  await run(src.dir, "add", ".");
  await run(src.dir, "commit", "-m", "c2");
  const sha2 = (await run(src.dir, "rev-parse", "HEAD")).stdout.trim();
  assert.equal(await hasSha(cache, sha2), false);
  assert.equal(await fetchSha(cache, src.dir, sha2), "fetched");
  assert.equal(await fetchSha(cache, src.dir, sha2), "cached");

  // A sha the store never saw.
  await assert.rejects(
    () => fetchSha(cache, src.dir, "0".repeat(40)),
    /fetch of 0{12}/,
  );
  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});

test("addWorktree: materializes the tree at the sha, reuses a matching worktree, prunes after wipe", async () => {
  const src = await makeSourceRepo();
  const cache = path.join(await tmp("wt"), "acme-demo");
  await ensureSharedRepo(src.dir, cache);
  await fetchSha(cache, src.dir, src.sha1);

  const runDir = await tmp("run");
  const repoDir = path.join(runDir, "workdir", "repo");
  assert.equal(await addWorktree(cache, src.sha1, repoDir), "added");
  // The tree is materialized: a.txt is on disk at the worktree.
  assert.equal(await fs.readFile(path.join(repoDir, "a.txt"), "utf8"), "hello\n");
  // HEAD is detached at the sha.
  const head = (await run(repoDir, "rev-parse", "HEAD")).stdout.trim();
  assert.equal(head, src.sha1);
  // Same sha again → reused (no re-add).
  assert.equal(await addWorktree(cache, src.sha1, repoDir), "reused");

  // Wipe the worktree dir (--rerun-full), then re-add: the stale
  // registration is pruned and the worktree re-materializes.
  await fs.rm(repoDir, { recursive: true, force: true });
  assert.equal(await addWorktree(cache, src.sha1, repoDir), "added");
  assert.equal(await fs.readFile(path.join(repoDir, "a.txt"), "utf8"), "hello\n");
  await fs.rm(runDir, { recursive: true, force: true });
  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});

test("paths.repoCachePath: <home>/repos/<org>-<repo> under BOOP_HOME", () => {
  const got = repoCachePath(
    { owner: "higharc", repo: "product" },
    { BOOP_HOME: "~/.boop-alt" },
    "/users/op",
  );
  assert.equal(got, path.join("/users/op", ".boop-alt", "repos", "higharc-product"));
});

// A source repo with a base branch and a feature branch: `main`
// holds c1, `feature` branches off c1 and adds c2. The PR under
// review is feature@c2 against main.
async function makeBranchedSourceRepo(): Promise<{
  dir: string;
  baseSha: string;
  headSha: string;
}> {
  const dir = await tmp("branched");
  await run(dir, "init", "--initial-branch=main");
  await run(dir, "config", "user.email", "t@t");
  await run(dir, "config", "user.name", "t");
  await run(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  await fs.writeFile(path.join(dir, "a.txt"), "hello\n");
  await run(dir, "add", ".");
  await run(dir, "commit", "-m", "c1");
  const baseSha = (await run(dir, "rev-parse", "HEAD")).stdout.trim();
  await run(dir, "checkout", "-b", "feature");
  await fs.writeFile(path.join(dir, "b.txt"), "world\n");
  await run(dir, "add", ".");
  await run(dir, "commit", "-m", "c2");
  const headSha = (await run(dir, "rev-parse", "HEAD")).stdout.trim();
  return { dir, baseSha, headSha };
}

test("fetchSha at LOCAL_CLONE_DEPTH brings the history the merge base needs", async () => {
  // The 2026-10-21 bug. A depth-1 fetch makes the fetched commit
  // a SHALLOW ROOT: git records it in the store's `shallow` file
  // and treats its parents as absent. Two shallow roots have no
  // merge base, so `git diff base...head` fails and the review
  // falls back to a two-dot range that compares trees — a 14-file
  // PR was reviewed as 10,801 files.
  const src = await makeBranchedSourceRepo();
  const cache = path.join(await tmp("depth"), "acme-demo");
  await ensureSharedRepo(src.dir, cache);

  // A new commit on the feature branch — the PR head the store
  // has never seen.
  await run(src.dir, "checkout", "feature");
  await fs.writeFile(path.join(src.dir, "c.txt"), "more\n");
  await run(src.dir, "add", ".");
  await run(src.dir, "commit", "-m", "c3");
  const headSha = (await run(src.dir, "rev-parse", "HEAD")).stdout.trim();

  // A depth-1 fetch grafts the head: the merge base is gone.
  await fetchSha(cache, src.dir, headSha, 1);
  assert.equal(
    await run(cache, "merge-base", "refs/heads/main", headSha).then(
      (r) => r.stdout.trim(),
      () => "",
    ),
    "",
    "a depth-1 fetch is expected to sever the merge base",
  );

  // The store's own history cannot repair it — the head's chain
  // is cut. A fetch with a real depth brings the chain down and
  // the merge base resolves.
  await fetchSha(cache, src.dir, headSha, LOCAL_CLONE_DEPTH);
  assert.equal(
    (await run(cache, "merge-base", "refs/heads/main", headSha)).stdout.trim(),
    src.baseSha,
    "a deep fetch must restore the merge base",
  );
  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});

test("fetchRef lands the base branch so the bare name resolves", async () => {
  // The runner's diff range names the base bare (PR_BASE_REF), and
  // a bare name resolves against refs/heads/<name> first. The bare
  // store has no remote.origin.fetch refspec, so a fetch without an
  // explicit refspec writes FETCH_HEAD only and no ref moves.
  const src = await makeBranchedSourceRepo();
  const cache = path.join(await tmp("ref"), "acme-demo");
  await ensureSharedRepo(src.dir, cache);
  await fetchRef(cache, src.dir, "feature");
  // The fetch lands in the remote-tracking namespace, and the bare
  // name is bound to it.
  const landed = (await run(cache, "rev-parse", "refs/remotes/origin/feature")).stdout.trim();
  assert.equal(landed, src.headSha);
  const bare = (await run(cache, "rev-parse", "feature")).stdout.trim();
  assert.equal(bare, src.headSha);
  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});

test("fetchRef works in a clone whose default branch is checked out", async () => {
  // Git refuses to fetch into the branch the working tree has
  // checked out — "refusing to fetch into branch 'refs/heads/main'
  // checked out at ...". A per-PR clone has its default branch
  // checked out, so the fetch has to land in the remote-tracking
  // namespace and the bare name has to be bound afterwards.
  const src = await makeBranchedSourceRepo();
  const clone = path.join(await tmp("cloned"), "repo");
  await execFile("git", ["clone", src.dir, clone]);
  await fetchRef(clone, src.dir, "main");
  const bare = (await run(clone, "rev-parse", "main")).stdout.trim();
  assert.equal(bare, src.baseSha);
  await fs.rm(clone, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});

test("bindRef points the base ref at a specific commit", async () => {
  // The shared store's refs/heads/<base> mirrors whatever the
  // remote had when the store was created, and that tip can be on
  // a diverged lineage. Binding the ref to the PR's base SHA
  // anchors the range on the exact commit the PR was opened
  // against — the same `update-ref` production's ensureBaseRef
  // does after the clone.
  const src = await makeBranchedSourceRepo();
  const cache = path.join(await tmp("bind"), "acme-demo");
  await ensureSharedRepo(src.dir, cache);
  await bindRef(cache, "main", src.baseSha);
  const bound = (await run(cache, "rev-parse", "refs/heads/main")).stdout.trim();
  assert.equal(bound, src.baseSha);
  assert.equal(
    (await run(cache, "merge-base", "refs/heads/main", src.headSha)).stdout.trim(),
    src.baseSha,
  );
  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});
