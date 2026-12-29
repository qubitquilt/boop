import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";

import { createCleanupRegistry, cloneRepo } from "./git.ts";
import type { ExecFileLike } from "../types.ts";

const execFileAsync = promisify(execFile);
import { useTokenadeDir } from "./tokenade_cli.ts";
import { compareCodeUnit } from "./strings.ts";

const PATHS = {
  repoDir: "/job/repo",
  configSrc: "/home/runner/.config/runner",
  netrc: "/tmp/boop-netrc",
  gitconfig: "/tmp/boop-gitconfig",
};

function makeMockFs() {
  const calls = [];
  return {
    calls,
    rm: async (...args) => { calls.push(["rm", args]); },
    mkdir: async (...args) => { calls.push(["mkdir", args]); },
    writeFile: async (...args) => { calls.push(["writeFile", args]); },
    unlink: async (...args) => { calls.push(["unlink", args]); },
  };
}

function makeMockExecFile() {
  const calls = [];
  const fn = async (...args) => { calls.push(args); return { stdout: "", stderr: "" }; };
  fn.calls = calls;
  return fn;
}

function makeCtx(overrides = {}) {
  return {
    prOwner: "qubitquilt",
    prRepo: "boop",
    prNumber: "42",
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    prBaseRef: "main",
    previousHeadSha: null,
    installationToken: "ghs_testtoken",
    home: "/home/runner",
    tenantRepo: "qubitquilt/qubitquilt-boop",
    repoMountPath: "/work",
    tenantCacheDir: null,
    ...overrides,
  };
}

function makeDeps(overrides = {}) {
  const cleanup = createCleanupRegistry({ errlog: () => {} });
  return {
    fs: makeMockFs(),
    execFile: makeMockExecFile(),
    paths: PATHS,
    cleanup,
    log: () => {},
    ...overrides,
  };
}

// The isolated path's git calls, in order. Each entry is the argv of
// one `git` invocation.
function gitArgs(calls) {
  return calls.filter((c) => c[0] === "git").map((c) => c[1]);
}

function cwdOf(calls, i) {
  return calls.filter((c) => c[0] === "git")[i]?.[2]?.cwd;
}

test("the isolated checkout refreshes the shared cache by SHA and creates no ref", async () => {
  const deps = makeDeps();
  const ctx = makeCtx({ tenantCacheDir: "/work/repo" });
  await cloneRepo(ctx.installationToken, ctx, deps);

  const args = gitArgs(deps.execFile.calls);
  const refresh = args.find((a) => a.includes("fetch") && a.includes("--no-write-fetch-head"));
  assert.ok(refresh, "expected a cache refresh that writes no FETCH_HEAD");
  // The head is fetched by name: a fetch of a raw object name
  // writes objects and FETCH_HEAD and creates no ref, so the shared
  // cache needs no lock.
  assert.ok(refresh.includes("0123456789abcdef0123456789abcdef01234567"));
  assert.ok(!refresh.some((a) => a.startsWith("+refs/")), "the refresh must not write a ref");
  assert.ok(!refresh.includes("--prune"), "the refresh must not prune refs another review may use");
});

test("the isolated checkout clones into the private dir with --reference to the cache", async () => {
  const deps = makeDeps();
  const ctx = makeCtx({ tenantCacheDir: "/work/repo" });
  await cloneRepo(ctx.installationToken, ctx, deps);

  const args = gitArgs(deps.execFile.calls);
  const clone = args.find((a) => a.includes("clone"));
  assert.ok(clone, "expected a clone");
  assert.ok(clone.includes("--reference"), "the clone must borrow the cache's objects");
  assert.equal(clone[clone.indexOf("--reference") + 1], "/work/repo");
  // The clone lands in the review's own directory, never in the
  // shared cache.
  assert.equal(clone[clone.length - 1], PATHS.repoDir);
  assert.notEqual(clone[clone.length - 1], "/work/repo", "the clone must not write into the shared cache");
});

test("the isolated checkout never checks out in the shared cache", async () => {
  const deps = makeDeps();
  const ctx = makeCtx({ tenantCacheDir: "/work/repo" });
  await cloneRepo(ctx.installationToken, ctx, deps);

  const gitCalls = deps.execFile.calls.filter((c) => c[0] === "git");
  for (const call of gitCalls) {
    const opts = call[2] ?? {};
    if (opts.cwd === "/work/repo") {
      // The only command allowed to run inside the shared cache is
      // the read-only probe and the object-appending refresh.
      const argv = call[1];
      const isProbe = argv.includes("rev-parse");
      const isRefresh = argv.includes("fetch");
      assert.ok(isProbe || isRefresh, `unexpected command in the shared cache: ${argv.join(" ")}`);
    }
  }
  const checkout = gitArgs(deps.execFile.calls).find((a) => a.includes("checkout"));
  assert.ok(checkout, "expected a checkout");
  assert.equal(cwdOf(deps.execFile.calls, gitArgs(deps.execFile.calls).indexOf(checkout)), PATHS.repoDir);
});

test("the isolated checkout fetches the head into the private clone when the cache does not have it", async () => {
  const deps = makeDeps();
  const ctx = makeCtx({ tenantCacheDir: "/work/repo" });
  // The `cat-file -e` probe answers "not visible": the clone has to
  // fetch the head itself.
  const execFile = deps.execFile;
  const wrapped = async (...args) => {
    if (args[0] === "git" && args[1].includes("cat-file")) {
      throw new Error("missing object");
    }
    return execFile(...args);
  };
  wrapped.calls = execFile.calls;
  await cloneRepo(ctx.installationToken, ctx, { ...deps, execFile: wrapped });

  const args = gitArgs(execFile.calls);
  const privateFetch = args.find((a) => a.includes("fetch") && !a.includes("--no-write-fetch-head"));
  assert.ok(privateFetch, "expected the private clone to fetch the head");
  assert.ok(privateFetch.includes("0123456789abcdef0123456789abcdef01234567"));
  // The private fetch runs in the private clone, not in the cache.
  const fetchIndex = args.indexOf(privateFetch);
  assert.equal(cwdOf(execFile.calls, fetchIndex), PATHS.repoDir);
});

test("the isolated checkout does not fetch the head twice when the cache already has it", async () => {
  const deps = makeDeps();
  const ctx = makeCtx({ tenantCacheDir: "/work/repo" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  const args = gitArgs(deps.execFile.calls);
  const fetches = args.filter((a) => a.includes("fetch"));
  assert.equal(fetches.length, 1, "only the cache refresh should fetch");
});

test("the isolated checkout falls back to a private clone when the cache is empty", async () => {
  const deps = makeDeps();
  const ctx = makeCtx({ tenantCacheDir: "/work/repo" });
  const execFile = deps.execFile;
  const wrapped = async (...args) => {
    // The cache probe fails: the init Job has not populated the cache.
    if (args[0] === "git" && args[1].includes("rev-parse") && args[2]?.cwd === "/work/repo") {
      throw new Error("not a git repository");
    }
    return execFile(...args);
  };
  wrapped.calls = execFile.calls;
  await cloneRepo(ctx.installationToken, ctx, { ...deps, execFile: wrapped });

  const args = gitArgs(execFile.calls);
  const clone = args.find((a) => a.includes("clone"));
  assert.ok(clone, "expected a clone");
  assert.ok(!clone.includes("--reference"), "an empty cache has nothing to borrow");
  assert.equal(clone[clone.length - 1], PATHS.repoDir);
});

// The shared mode borrows nothing and clones nothing: it reuses the
// PVC's own clone. What the shared mode checks out INTO is the
// BOOP-15 path's business, and those tests assert it.
test("the shared mode borrows nothing and clones nothing", async () => {
  const deps = makeDeps();
  const ctx = makeCtx({ tenantCacheDir: null });
  await cloneRepo(ctx.installationToken, ctx, deps);
  const args = gitArgs(deps.execFile.calls);
  assert.ok(!args.some((a) => a.includes("--reference")), "the shared mode must not borrow");
  assert.ok(!args.some((a) => a.includes("clone")), "the shared mode reuses the PVC's clone");
});

// --- the tokenade index -------------------------------------------------

test("the tokenade index moves to the review's own directory", () => {
  const before = { ...process.env };
  try {
    useTokenadeDir("/job/.tokenade");
    assert.equal(process.env.TOKENADE_CONFIG_DIR, "/job/.tokenade");
    assert.equal(process.env.TOKENADE_INDEX_DB, "/job/.tokenade/index.db");
    assert.equal(process.env.TOKENADE_SEMANTIC_DB, "/job/.tokenade/semantic.db");
    assert.equal(process.env.TOKENADE_DEDUP_DB, "/job/.tokenade/dedup.db");
    assert.equal(process.env.TOKENADE_FOLD_STORE_DB, "/job/.tokenade/fold_store.db");
    assert.equal(process.env.TOKENADE_FILE_SEARCH_DB, "/job/.tokenade/file_search.db");
    assert.equal(process.env.TOKENADE_STASH_DIR, "/job/.tokenade/stash");
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in before)) delete process.env[key];
    }
    Object.assign(process.env, before);
  }
});

// --- against a real git ------------------------------------------------

// gitEnv is the environment the test's own git commands run under: an
// identity to commit with, and no prompt for a missing credential.
function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    GIT_TERMINAL_PROMPT: "0",
  };
}

// gitType is the object type of a SHA in a repository, or "" when the
// repository does not have it. The probe has to tolerate the miss:
// "the head is absent" is the state the test asserts before the run.
function gitType(cwd: string, sha: string): string {
  try {
    return execFileSync("git", ["cat-file", "-t", sha], { cwd, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

// duOf is the on-disk size of a directory, in KiB.
function duOf(dir: string): number {
  const out = execFileSync("sh", ["-c", `du -sk ${dir} | cut -f1`], { encoding: "utf8" }).trim();
  return Number(out) || 0;
}

// The real-git test needs git on PATH. It is skipped, not failed,
// when git is absent.
function gitAvailable() {
  try {
    execFileSync("git", ["--version"], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

test("a private clone borrows the cache's objects and leaves it unchanged", { skip: !gitAvailable() }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "boop-isolated-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // A cache with one commit.
  const origin = join(root, "origin");
  const cache = join(root, "cache");
  const privateDir = join(root, "private");
  mkdirSync(origin, { recursive: true });
  writeFileSync(join(origin, "a.txt"), "one\n");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git(origin, "init", "-q", "-b", "main");
  git(origin, "config", "user.email", "t@t");
  git(origin, "config", "user.name", "t");
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "base");
  git(root, "clone", "-q", "--no-checkout", origin, cache);
  git(cache, "checkout", "-q", "-B", "main", "origin/main");

  const before = execFileSync("sh", ["-c", `find ${cache}/.git -type f -exec shasum {} \\; | sort | shasum`], { encoding: "utf8" });

  // The private clone borrows the cache's objects.
  git(root, "clone", "-q", "--reference", cache, "--no-checkout", origin, privateDir);
  const alternates = execFileSync("cat", [join(privateDir, ".git/objects/info/alternates")], { encoding: "utf8" });
  assert.ok(alternates.includes(join(cache, ".git/objects")), "the clone must borrow the cache's objects");

  // The cache is untouched by the borrow.
  const after = execFileSync("sh", ["-c", `find ${cache}/.git -type f -exec shasum {} \\; | sort | shasum`], { encoding: "utf8" });
  assert.equal(after, before, "the shared cache must be byte-identical after the borrow");

  // The private clone's own object store stays empty: the history is
  // borrowed, not copied.
  const privBytes = Number(execFileSync("sh", ["-c", `du -sk ${privateDir}/.git/objects | cut -f1`], { encoding: "utf8" }).trim());
  assert.ok(privBytes < 64, `the private object store should stay tiny, got ${privBytes} KiB`);
});

// --- the shipped composition, against real git -------------------------

// The isolated checkout against a local bare origin, through the real
// `cloneRepo` and the real git.
//
// The argv tests above pin the command sequence against a mocked
// execFile. This one runs the shipped code end to end, so the three
// claims the mode rests on are checked against git itself rather than
// against the test's idea of git:
//
//   - the cache gained the head's objects and NO ref (the refresh
//     fetches by SHA, so it takes no lock);
//   - the private clone BORROWED those objects (its own object store
//     stays empty; the alternates file points at the cache);
//   - the private tree is at the head SHA.
test("the isolated checkout borrows the cache and leaves it ref-free", { skip: !gitAvailable() }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "boop-isolated-real-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const origin = join(root, "origin");
  const cache = join(root, "cache");
  const repoDir = join(root, "private");
  mkdirSync(origin, { recursive: true });
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();

  git(origin, "init", "-q", "--bare");
  const work = join(root, "work");
  git(root, "clone", "-q", `file://${origin}`, work);
  git(work, "config", "user.name", "t");
  git(work, "config", "user.email", "t@example.com");
  writeFileSync(join(work, "a.txt"), "one\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  git(work, "branch", "-M", "main");
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-q", "-b", "topic");
  writeFileSync(join(work, "b.txt"), "two\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "pr head");
  const head = git(work, "rev-parse", "HEAD");
  git(work, "push", "-q", "origin", "HEAD:topic");

  // The cache holds main only: the PR head is absent, so the review
  // has to fetch it.
  git(root, "clone", "-q", "--single-branch", "--branch", "main", "--no-checkout", `file://${origin}`, cache);
  git(cache, "checkout", "-q", "-B", "main", "origin/main");
  assert.equal(gitType(cache, head), "", "the PR head must start absent from the cache");

  const refsBefore = git(cache, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean).sort(compareCodeUnit);
  const objectsBefore = duOf(join(cache, ".git/objects"));

  const deps = {
    fs: fsPromises,
    execFile: execFileAsync as unknown as ExecFileLike,
    paths: { repoDir, netrc: join(root, "netrc"), gitconfig: join(root, "gitconfig") },
    cleanup: createCleanupRegistry({ errlog: () => {} }),
    log: () => {},
    repoUrl: `file://${origin}`,
  };
  const ctx = {
    ...makeCtx(),
    prBaseRef: "main",
    prHeadSha: head,
    tenantRepo: "qubitquilt/qubitquilt-boop",
    tenantCacheDir: cache,
    home: root,
  };
  await cloneRepo(ctx.installationToken, ctx, deps);

  // 1. The cache gained the head's OBJECTS and no ref.
  assert.equal(gitType(cache, head), "commit", "the refresh must fetch the head into the cache");
  const refsAfter = git(cache, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean).sort(compareCodeUnit);
  assert.deepEqual(refsAfter, refsBefore, "the refresh must create no ref in the shared cache");
  assert.ok(duOf(join(cache, ".git/objects")) > objectsBefore, "the refresh must add objects to the cache");

  // 2. The private clone BORROWED them: its own object store is
  // empty and its alternates point at the cache.
  const alternates = readFileSync(join(repoDir, ".git/objects/info/alternates"), "utf8");
  assert.ok(alternates.includes(join(cache, ".git/objects")), "the private clone must borrow the cache's objects");
  assert.ok(duOf(join(repoDir, ".git/objects")) < 64, "the private clone must not copy the cache's objects");

  // 3. The private tree is at the head SHA, and the diff is real.
  assert.equal(git(repoDir, "rev-parse", "HEAD"), head);
  assert.equal(git(repoDir, "diff", "--name-only", "main...HEAD"), "b.txt");
});
