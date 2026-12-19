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

test("ensureSharedRepo: two concurrent creators of one store, one clone", async () => {
  // The creation race the module's comment describes: two reviews of
  // the same repository find no store, both clone it, and the second
  // one's rm and rename deletes the first one's fresh store - while
  // the first one is about to fetch into it.
  //
  // The lock makes the second creator WAIT: one call clones, the
  // other finds the store it cloned.
  const src = await makeSourceRepo();
  const cache = path.join(await tmp("create"), "acme-demo");
  const results = await Promise.all([
    ensureSharedRepo(src.dir, cache),
    ensureSharedRepo(src.dir, cache),
  ]);
  const created = results.filter((r) => r === "created").length;
  if (created !== 1) {
    t.Errorf(
      "%d of the two callers cloned the store, want 1: the second clone deletes the first one's store",
      created,
    );
  }
  // The store is intact: it is a bare repo holding the source's
  // commit.
  const { stdout: head } = await run(cache, "rev-parse", "HEAD");
  if (!head.trim()) {
    t.Errorf("the store has no HEAD: %q", head)
  }
  const { stdout: sha } = await run(src.dir, "rev-parse", "HEAD");
  await run(cache, "cat-file", "-e", `${sha.trim()}^{commit}`);

  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});

test("fetchSha: two concurrent fetches into one store both land", async () => {
  // The store's fetch writes the store's config file: a
  // `--filter=blob:none` fetch records a promisor remote there, and
  // the first fetch into a store that is not a promisor repo yet
  // upgrades its format version - both are config writes. Two
  // concurrent fetches into one store therefore collide, and the
  // loser fails with "could not lock config file config".
  //
  // This is the local-concurrency case: two `boop-local review`
  // runs of the same repository at the same time. The store's lock
  // serialises them.
  const src = await makeSourceRepo();
  const cache = path.join(await tmp("concurrent"), "acme-demo");
  await ensureSharedRepo(src.dir, cache);

  // Two new heads, neither of them in the store.
  const shas: string[] = [];
  for (const name of ["b", "c"]) {
    await fs.writeFile(path.join(src.dir, `${name}.txt`), `${name}\n`);
    await run(src.dir, "add", ".");
    await run(src.dir, "commit", "-m", `c-${name}`);
    shas.push((await run(src.dir, "rev-parse", "HEAD")).stdout.trim());
  }

  const results = await Promise.allSettled(
    shas.map((sha) => fetchSha(cache, src.dir, sha)),
  );
  for (const [i, result] of results.entries()) {
    if (result.status === "rejected") {
      throw new Error(
        `the concurrent fetch of ${shas[i]?.slice(0, 12)} failed: ${result.reason}`,
      );
    }
    // Either answer is right: the lock serialises the two fetches,
    // and the second one brings the first one's commit along with
    // it (they are two commits of one branch), so the first can find
    // its commit already cached. What matters is that neither fetch
    // FAILED - without the lock, the loser of the pair collides on
    // the store's config file and fails.
    assert.ok(
      result.value === "fetched" || result.value === "cached",
      `the concurrent fetch of ${shas[i]?.slice(0, 12)} answered ${result.value}`,
    );
  }
  for (const sha of shas) {
    assert.equal(await hasSha(cache, sha), true, `the store is missing ${sha.slice(0, 12)}`);
  }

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

test("a broken shallow probe is logged, not silently read as complete", async () => {
  // Only a MISSING shallow file means complete history. Any other
  // failure (an unreadable file, a probe that cannot resolve) leaves
  // the question unanswered, and the presence-only check that follows
  // would hide it — so the probe has to say so.
  if (process.getuid?.() === 0) return; // chmod cannot un-read a file for root
  const src = await makeBranchedSourceRepo();
  const cache = path.join(await tmp("probe"), "acme-demo");
  await ensureSharedRepo(src.dir, cache);
  // A new commit the store has never seen, fetched at depth 1: git
  // records it in the store's `shallow` file as a shallow root.
  await run(src.dir, "checkout", "feature");
  await fs.writeFile(path.join(src.dir, "c.txt"), "more\n");
  await run(src.dir, "add", ".");
  await run(src.dir, "commit", "-m", "c3");
  const headSha = (await run(src.dir, "rev-parse", "HEAD")).stdout.trim();
  await fetchSha(cache, src.dir, headSha, 1);
  const shallowRel = (await run(cache, "rev-parse", "--git-path", "shallow")).stdout.trim();
  const shallowPath = path.isAbsolute(shallowRel)
    ? shallowRel
    : path.join(cache, shallowRel);
  assert.ok(shallowRel, "the depth-1 fetch must record a shallow root");
  await fs.chmod(shallowPath, 0o000);
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    // The sha is present and the probe cannot answer, so the repair
    // fetch is skipped — the outcome the old code had, now with a
    // line saying why.
    assert.equal(await fetchSha(cache, src.dir, headSha), "cached");
  } finally {
    console.warn = realWarn;
    await fs.chmod(shallowPath, 0o644);
  }
  assert.equal(warnings.length, 1, "a broken probe logs one line");
  assert.match(warnings[0]!, /shallow probe failed/);
  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});

test("fetchRef lands the base branch so the bare name resolves", async () => {
  // The runner's diff range names the base bare (PR_BASE_REF), and
  // a bare name resolves against refs/heads/<name> first. The bare
  // store has no remote.origin.fetch refspec, so a fetch without an
  // explicit refspec writes FETCH_HEAD only and no ref moves.
  //
  // The fixture advances the source AFTER the store is created: the
  // bare clone already carries `refs/heads/feature` at the old tip,
  // so a test that fetched the tip it already had would pass with
  // the fetch deleted. The fetch has to MOVE the ref.
  const src = await makeBranchedSourceRepo();
  const cache = path.join(await tmp("ref"), "acme-demo");
  await ensureSharedRepo(src.dir, cache);
  const before = (await run(cache, "rev-parse", "feature")).stdout.trim();
  assert.equal(before, src.headSha, "fixture setup: the store starts at the old tip");
  // The source moves on; the store does not know yet.
  await fs.writeFile(path.join(src.dir, "c.txt"), "later\n");
  await run(src.dir, "add", ".");
  await run(src.dir, "commit", "-m", "c3");
  const movedSha = (await run(src.dir, "rev-parse", "HEAD")).stdout.trim();
  await fetchRef(cache, src.dir, "feature");
  // The fetch lands in the remote-tracking namespace, and the bare
  // name is bound to the NEW tip.
  const landed = (await run(cache, "rev-parse", "refs/remotes/origin/feature")).stdout.trim();
  assert.equal(landed, movedSha);
  const bare = (await run(cache, "rev-parse", "feature")).stdout.trim();
  assert.equal(bare, movedSha);
  assert.notEqual(bare, before, "the bare name must have moved");
  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});

test("fetchRef works in a clone whose default branch is checked out", async () => {
  // Git refuses to fetch into the branch the working tree has
  // checked out — "refusing to fetch into branch 'refs/heads/main'
  // checked out at ...". A per-PR clone has its default branch
  // checked out, so the fetch has to land in the remote-tracking
  // namespace and the bare name has to be bound afterwards.
  //
  // The clone has to actually hold that checked-out branch: the
  // fixture leaves its source on `feature`, so a plain clone
  // checked `feature` out and the fetch below targeted `main` —
  // the guard was never exercised. Check `main` out in the source
  // first, so the clone's checked-out branch IS the fetched one.
  const src = await makeBranchedSourceRepo();
  await run(src.dir, "checkout", "main");
  const clone = path.join(await tmp("cloned"), "repo");
  await execFile("git", ["clone", src.dir, clone]);
  const checkedOut = (await run(clone, "rev-parse", "--abbrev-ref", "HEAD")).stdout.trim();
  assert.equal(checkedOut, "main", "fixture setup: the clone must hold main checked out");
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
  //
  // The fixture advances the source AFTER the store is created:
  // the bare clone already has `refs/heads/main` at the base
  // commit, so a test that bound the value already there would
  // pass with `bindRef` deleted. The bind has to MOVE the ref.
  const src = await makeBranchedSourceRepo();
  const cache = path.join(await tmp("bind"), "acme-demo");
  await ensureSharedRepo(src.dir, cache);
  const before = (await run(cache, "rev-parse", "refs/heads/main")).stdout.trim();
  assert.equal(before, src.baseSha, "fixture setup: the store starts at the old tip");
  // The base moves on; the PR's base SHA stays where the PR was
  // opened — one commit AHEAD of what the store holds only if the
  // source advanced, which is the case the store's stale tip
  // creates.
  await fs.writeFile(path.join(src.dir, "d.txt"), "base moved\n");
  await run(src.dir, "add", ".");
  await run(src.dir, "commit", "-m", "c4");
  const prBaseSha = (await run(src.dir, "rev-parse", "HEAD")).stdout.trim();
  await bindRef(cache, "main", prBaseSha);
  const bound = (await run(cache, "rev-parse", "refs/heads/main")).stdout.trim();
  assert.equal(bound, prBaseSha);
  assert.notEqual(bound, before, "the ref must have moved");
  await fs.rm(cache, { recursive: true, force: true });
  await fs.rm(src.dir, { recursive: true, force: true });
});
