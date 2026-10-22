// BOOP-359: the staging ladder, end to end.
//
// The 2026-10-21 incident lived in the ORDER of this ladder, and no
// test exercised it: the store, the base fetch, the new head, the
// worktree, the bind, and the re-measure are reachable only from
// `main()`, so a reorder shipped green. These tests drive the two
// exported pieces against a real fixture remote:
//
//   1. stageSharedWorktree fetches the head BEFORE the worktree add.
//      A store created by an earlier review does not hold a head
//      pushed since, and `worktree add --detach` fails with
//      "invalid reference" on it — the old order dropped the cache
//      and paid a full per-PR clone for every unseen head.
//   2. establishDiffBase's retry deepens the BASE side. An old PR
//      on an active branch has a fork point deeper than the base's
//      fetch: deepening the head to 1,000 left `merge-base`
//      unresolved, and deepening the base ref resolved it.
//   3. A zero changedFiles count is a failed measurement, not an
//      empty PR: merge-base succeeding while the diff call dies
//      must not read as a good measurement.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile as execFileCb } from "node:child_process";

import { establishDiffBase, stageSharedWorktree } from "./review.ts";

const execFile = promisify(execFileCb);

const FORK_AT = 10; // the commit the feature branch forks from
const FEATURE_COMMITS = 210; // > LOCAL_CLONE_DEPTH, so the head's fetch misses the fork
const MAIN_AFTER_FORK = 205; // baseSha sits past LOCAL_CLONE_DEPTH from the fork

async function tmp(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `boop-ladder-${prefix}-`));
}

async function run(dir: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd: dir });
  return stdout;
}

/**
 * A fixture remote whose fork point sits deeper than one fetch
 * depth: main carries MAIN_AFTER_FORK commits past the fork, the
 * feature branch carries FEATURE_COMMITS of its own, and the PR's
 * base SHA is main's tip when the PR was opened.
 */
async function makeDeepForkFixture(): Promise<{
  dir: string;
  baseSha: string;
  headSha: string;
  forkSha: string;
}> {
  const dir = await tmp("remote");
  await run(dir, "init", "--initial-branch=main");
  await run(dir, "config", "user.email", "t@t");
  await run(dir, "config", "user.name", "t");
  // fetchSha fetches by raw SHA, which a stock local uploadpack
  // refuses to serve.
  await run(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  const commit = async (n: number, file: string) => {
    await fs.writeFile(path.join(dir, file), `${n}\n`);
    await run(dir, "add", ".");
    await run(dir, "commit", "-m", `c${n}`);
  };
  for (let i = 1; i <= FORK_AT; i++) await commit(i, `main-${i}.txt`);
  const forkSha = (await run(dir, "rev-parse", "HEAD")).trim();
  await run(dir, "checkout", "-b", "feature");
  for (let i = 1; i <= FEATURE_COMMITS; i++) await commit(i, `feature-${i}.txt`);
  const headSha = (await run(dir, "rev-parse", "HEAD")).trim();
  await run(dir, "checkout", "main");
  for (let i = FORK_AT + 1; i <= FORK_AT + MAIN_AFTER_FORK; i++) await commit(i, `main-${i}.txt`);
  // The PR's base: main's tip when the PR was opened — deep enough
  // past the fork that a depth-200 fetch of it cannot reach back.
  const baseSha = (await run(dir, "rev-parse", "HEAD")).trim();
  return { dir, baseSha, headSha, forkSha };
}

test("stageSharedWorktree fetches the head before the worktree add", async () => {
  const remote = await makeDeepForkFixture();
  const store = path.join(await tmp("store"), "acme-demo.git");
  // An EMPTY store: whatever the shared repo held when it was
  // created, this head is not in it. The old order added the
  // worktree first and failed with "invalid reference".
  await run(store.replace(path.basename(store), ""), "init", "--bare", path.basename(store) === "" ? "." : path.basename(store));
  const repoDir = path.join(await tmp("wt"), "repo");

  const result = await stageSharedWorktree({
    storePath: store,
    remote: remote.dir,
    baseSha: remote.baseSha,
    headSha: remote.headSha,
    repoDir,
  });
  assert.equal(result, "added");
  const head = (await run(repoDir, "rev-parse", "HEAD")).trim();
  assert.equal(head, remote.headSha, "the worktree must hold the PR's head");
  // And the base commit came along, so establishDiffBase's own
  // base fetch is a cached no-op.
  const { stdout: hasBase } = await execFile(
    "git",
    ["-C", store, "cat-file", "-e", `${remote.baseSha}^{commit}`],
  );
  assert.ok(hasBase !== undefined);
  await fs.rm(store, { recursive: true, force: true });
  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.rm(remote.dir, { recursive: true, force: true });
});

test("establishDiffBase deepens the base side when the fork point is deeper than one fetch", async () => {
  const remote = await makeDeepForkFixture();
  const store = path.join(await tmp("store2"), "acme-demo.git");
  await fs.mkdir(store, { recursive: true });
  await run(store, "init", "--bare");
  const repoDir = path.join(await tmp("wt2"), "repo");
  await stageSharedWorktree({
    storePath: store,
    remote: remote.dir,
    baseSha: remote.baseSha,
    headSha: remote.headSha,
    repoDir,
  });

  const measured = await establishDiffBase({
    cwd: repoDir,
    remote: remote.dir,
    baseRef: "main",
    baseSha: remote.baseSha,
    headSha: remote.headSha,
    storePath: store,
  });
  // The pre-fix ladder returned null here: the head-side deepen
  // cannot reach a fork that lives on the base's side of the graph.
  assert.ok(measured, "the ladder must resolve a deep fork point");
  assert.equal(measured!.mergeBase, remote.forkSha, "the merge base is the true fork point");
  // F1's guard: a measurement with zero files is a failure. This
  // PR changes 210 files.
  assert.ok(measured!.changedFiles >= FEATURE_COMMITS);
  await fs.rm(store, { recursive: true, force: true });
  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.rm(remote.dir, { recursive: true, force: true });
});

test("establishDiffBase treats a zero-file merge as a failed measurement", async () => {
  // merge-base succeeding while the diff call dies (the 32 MB
  // output cap) used to read as a good measurement with a zero
  // count: the gate logged ok and the review proceeded having
  // measured nothing. A feature branch of empty commits produces
  // the same shape honestly — merge base resolves, diff is empty —
  // and the ladder must refuse it rather than measure nothing.
  const remote = await tmp("remote-empty");
  await run(remote, "init", "--initial-branch=main");
  await run(remote, "config", "user.email", "t@t");
  await run(remote, "config", "user.name", "t");
  await run(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
  await fs.writeFile(path.join(remote, "a.txt"), "hello\n");
  await run(remote, "add", ".");
  await run(remote, "commit", "-m", "c1");
  const baseSha = (await run(remote, "rev-parse", "HEAD")).trim();
  await run(remote, "checkout", "-b", "feature");
  for (let i = 1; i <= 3; i++) {
    // Empty commits: the diff between the branches is zero files.
    await run(remote, "commit", "--allow-empty", "-m", `f${i}`);
  }
  const headSha = (await run(remote, "rev-parse", "HEAD")).trim();

  const store = path.join(await tmp("store3"), "acme-demo.git");
  await fs.mkdir(store, { recursive: true });
  await run(store, "init", "--bare");
  const repoDir = path.join(await tmp("wt3"), "repo");
  await stageSharedWorktree({
    storePath: store,
    remote,
    baseSha,
    headSha,
    repoDir,
  });
  const measured = await establishDiffBase({
    cwd: repoDir,
    remote,
    baseRef: "main",
    baseSha,
    headSha,
    storePath: store,
  });
  assert.equal(measured, null, "a zero-file merge is a failed measurement");
  await fs.rm(store, { recursive: true, force: true });
  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.rm(remote, { recursive: true, force: true });
});
