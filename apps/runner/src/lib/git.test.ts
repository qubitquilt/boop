import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  createCleanupRegistry,
  createCredentialPaths,
  resolveExistingCheckoutAncestors,
  writeCredentialFile,
  writeGitconfig,
  stripAmbientGitEnv,
  cloneRepo,
  countDiffHunks,
  postProcessRangeDiff,
  reviewDelta,
  REVIEW_CLONE_DEPTH,
} from "./git.ts";
import type { ExecFileLike } from "../types.ts";

const execFileAsync = promisify(execFile);

// #1014: this file spawns real git. Ambient GIT_CONFIG_* (a host's
// credential helper, or a count whose keys are absent) and
// credential-shaped env vars must not reach those children or a
// failure message, so scrub them once at load. Tests that need a
// token pass a fixture value explicitly. cleanGitEnv applies the
// same strip when a test builds a child env later, which keeps this
// file correct when run standalone without the suite-wide scrub
// (scripts/test-env-scrub.mjs, loaded by the Makefile test target).
for (const key of Object.keys(process.env)) {
  if (
    key === "GIT_CONFIG" ||
    key.startsWith("GIT_CONFIG_") ||
    key.endsWith("_TOKEN") ||
    key.endsWith("_SECRET")
  ) {
    delete process.env[key];
  }
}

function cleanGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  // Extra is test-controlled and wins verbatim (a test may set
  // GIT_CONFIG_GLOBAL itself); only the ambient base is stripped.
  return { ...stripAmbientGitEnv(process.env), ...extra };
}

const PATHS = {
  repoDir: "/work/repo",
  // configSrc is the runner-config ConfigMap mount — kept
  // because buildBoopPrompt reads skill files from there.
  configSrc: "/home/runner/.config/runner",
  netrc: "/tmp/boop-netrc",
  gitconfig: "/tmp/boop-gitconfig",
};

// --- CleanupRegistry ----------------------------------------------------

test("CleanupRegistry runs hooks in parallel and swallows failures", async () => {
  const calls = [];
  const reg = createCleanupRegistry({ errlog: () => {} });
  reg.register(async () => { calls.push("a"); });
  reg.register(async () => { calls.push("b"); throw new Error("boom"); });
  reg.register(async () => { calls.push("c"); });
  await reg.runAll();
  // All three were invoked despite the middle one failing.
  assert.deepEqual(calls.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["a", "b", "c"]);
});

test("CleanupRegistry.runAll is idempotent (does not re-run hooks)", async () => {
  const reg = createCleanupRegistry({ errlog: () => {} });
  let runs = 0;
  reg.register(async () => { runs++; });
  await reg.runAll();
  await reg.runAll();
  assert.equal(runs, 1);
});

test("CleanupRegistry surfaces failures via errlog", async () => {
  const logs = [];
  const reg = createCleanupRegistry({
    errlog: (stage, msg, extra) => logs.push({ stage, msg, extra }),
  });
  reg.register(async () => { throw new Error("kaboom"); });
  await reg.runAll();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].stage, "cleanup");
  assert.equal(logs[0].msg, "cleanup step failed");
  assert.match(logs[0].extra.err, /kaboom/);
});

test("credential directories are private, unique, and independently cleaned", async () => {
  const first = createCleanupRegistry({ errlog: () => {} });
  const second = createCleanupRegistry({ errlog: () => {} });
  const [a, b] = await Promise.all([createCredentialPaths(first, "/work/repo"), createCredentialPaths(second, "/work/repo")]);
  const aDir = join(a.netrc, "..");
  const bDir = join(b.netrc, "..");
  try {
    assert.notEqual(aDir, bDir);
    assert.equal((await fsPromises.stat(aDir)).mode & 0o777, 0o700);
    await writeCredentialFile("test-token", fsPromises, first, a);
    await writeGitconfig(fsPromises, first, a);
    await writeCredentialFile("other-test-token", fsPromises, second, b);
    await writeGitconfig(fsPromises, second, b);
    for (const path of [a.netrc, a.gitconfig, b.netrc, b.gitconfig]) {
      assert.equal((await fsPromises.stat(path)).mode & 0o777, 0o600);
    }
    await first.runAll();
    await assert.rejects(fsPromises.stat(aDir), { code: "ENOENT" });
    assert.ok(await fsPromises.stat(b.netrc));
  } finally {
    await first.runAll();
    await second.runAll();
  }
  await assert.rejects(fsPromises.stat(bDir), { code: "ENOENT" });
});

test("credential directory cleanup removes a partial write", async () => {
  const cleanup = createCleanupRegistry({ errlog: () => {} });
  const paths = await createCredentialPaths(cleanup, "/work/repo");
  await fsPromises.writeFile(paths.netrc, "partial", { mode: 0o600 });
  await cleanup.runAll();
  await assert.rejects(fsPromises.stat(join(paths.netrc, "..")), { code: "ENOENT" });
});

test("concurrent cleanup callers wait for in-flight removals", async () => {
  const cleanup = createCleanupRegistry({ errlog: () => {} });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  cleanup.register(async () => { await gate; });
  const first = cleanup.runAll();
  let finished = false;
  const second = cleanup.runAll().then(() => { finished = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  release();
  await Promise.all([first, second]);
  assert.equal(finished, true);
});

test("cleanup drains hooks registered while a batch is in flight", async () => {
  const cleanup = createCleanupRegistry({ errlog: () => {} });
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const events: string[] = [];
  cleanup.register(async () => {
    entered();
    await gate;
    cleanup.register(() => { events.push("late"); });
    events.push("first");
  });
  const first = cleanup.runAll();
  await started;
  const second = cleanup.runAll();
  release();
  await first;
  assert.deepEqual(events, ["first", "late"]);
  await second;
  assert.deepEqual(events, ["first", "late"]);
});

test("cleanup runs actions registered immediately after an empty drain", async () => {
  const cleanup = createCleanupRegistry({ errlog: () => {} });
  const first = cleanup.runAll();
  let ran = false;
  cleanup.register(() => { ran = true; });
  await cleanup.runAll();
  await first;
  assert.equal(ran, true);
});

test("credential paths reject TMPDIR inside a checkout, including symlink aliases", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "boop-contained-"));
  const repo = join(root, "repo");
  const temp = join(repo, "temp");
  const sibling = join(root, "repo-other");
  mkdirSync(temp, { recursive: true });
  mkdirSync(sibling);
  await fsPromises.symlink(temp, join(root, "alias"));
  await fsPromises.symlink(repo, join(root, "repo-alias"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const oldTmp = process.env.TMPDIR;
  const cleanup = createCleanupRegistry({ errlog: () => {} });
  try {
    for (const dir of [temp, join(root, "alias")]) {
      process.env.TMPDIR = dir;
      await assert.rejects(createCredentialPaths(cleanup, repo), /system temp directory must be outside the repository checkout/);
      assert.deepEqual(await fsPromises.readdir(temp), []);
    }
    process.env.TMPDIR = temp;
    await assert.rejects(createCredentialPaths(cleanup, join(root, "repo-alias")), /system temp directory must be outside the repository checkout/);
    assert.deepEqual(await fsPromises.readdir(temp), []);
    process.env.TMPDIR = sibling;
    const paths = await createCredentialPaths(cleanup, repo);
    assert.equal(await fsPromises.realpath(dirname(dirname(paths.netrc))), await fsPromises.realpath(sibling));
  } finally {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
    await cleanup.runAll();
  }
});

test("credential paths support a missing checkout beneath a symlinked ancestor", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "boop-missing-repo-"));
  const work = join(root, "work");
  const temp = join(root, "temp");
  mkdirSync(work);
  mkdirSync(temp);
  await fsPromises.symlink(work, join(root, "alias"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const oldTmp = process.env.TMPDIR;
  const cleanup = createCleanupRegistry({ errlog: () => {} });
  try {
    process.env.TMPDIR = temp;
    const checkout = join(root, "alias", "new", "repo");
    assert.equal(await resolveExistingCheckoutAncestors(checkout), join(await fsPromises.realpath(work), "new", "repo"));
    const paths = await createCredentialPaths(cleanup, checkout);
    await writeCredentialFile("test-token", fsPromises, cleanup, paths);
    assert.ok(await fsPromises.stat(paths.netrc));
  } finally {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
    await cleanup.runAll();
  }
});

// --- cloneRepo ----------------------------------------------------------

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
    // BOOP-15: legacy path (single-tenant cluster).
    // Cached tests override these.
    tenantRepo: null,
    repoMountPath: null,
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

test("cloneRepo runs clone, lfs install, fetch, and checkout (BOOP-7: scoped pull skipped when no diff paths)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  // BOOP-6 added `git lfs install --local` at index 1. BOOP-7
  // replaced the unconditional `git lfs pull` with a scoped pull:
  // first `git diff --name-only <range>` enumerates the diff
  // paths; if that returns empty, the runner skips the pull
  // entirely. The default mock execFile returns stdout="", so
  // `git diff --name-only` produces an empty list and no LFS
  // pull calls are made. BOOP-385 added the local base ref at
  // index 4, so the diff moved to index 5.
  assert.equal(deps.execFile.calls.length, 6);
  // Each invocation's first arg is the binary ("git").
  for (const call of deps.execFile.calls) {
    assert.equal(call[0], "git");
  }
  // Args are arrays starting at index 2.
  const op = (i) => deps.execFile.calls[i][1];
  assert.ok(op(0).includes("clone"));
  // `git lfs install --local` runs immediately after the clone,
  // before fetch, so the LFS filters are wired into the working
  // tree the moment the diff lands.
  assert.ok(op(1).includes("lfs"));
  assert.ok(op(1).includes("install"));
  assert.ok(op(1).includes("--local"));
  assert.ok(op(2).includes("fetch"));
  assert.ok(op(3).includes("checkout"));
  // BOOP-385: the local base ref lands after the checkout, which
  // detached HEAD, so moving a local ref is safe there.
  assert.ok(op(4).includes("rev-parse"));
});

test("cloneRepo uses `git fetch origin -- <refs>` (positional refs after `--`)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  // BOOP-6 inserted `git lfs install --local` at index 1, so
  // the fetch moved from 1 to 2.
  const fetchArgs = deps.execFile.calls[2][1];
  const sepIdx = fetchArgs.indexOf("--");
  assert.ok(sepIdx > -1, "expected `--` separator in fetch args");
  assert.deepEqual(fetchArgs.slice(sepIdx + 1), ["main", "0123456789abcdef0123456789abcdef01234567"]);
});

test("cloneRepo includes previousHeadSHA in fetch when set", async () => {
  const deps = makeDeps();
  const ctx = makeCtx({ previousHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  // BOOP-6 inserted `git lfs install --local` at index 1, so
  // the fetch moved from 1 to 2.
  const fetchArgs = deps.execFile.calls[2][1];
  const sepIdx = fetchArgs.indexOf("--");
  assert.deepEqual(
    fetchArgs.slice(sepIdx + 1),
    ["main", "0123456789abcdef0123456789abcdef01234567", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
  );
});

test("cloneRepo checks out the head SHA", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  // BOOP-6 inserted `git lfs install --local` at index 1 and
  // moved `git lfs pull` to index 4, so the checkout moved from
  // 2 to 3.
  const checkoutArgs = deps.execFile.calls[3][1];
  // The head SHA must be the positional argument to `git checkout`.
  // Do NOT use `--` between `checkout` and the SHA: `git checkout -- <pathspec>`
  // interprets the SHA as a filesystem path, not a commit ref. The
  // checkout command is therefore `git checkout <sha>` — no `--`.
  assert.deepEqual(checkoutArgs, [
    "checkout",
    "0123456789abcdef0123456789abcdef01234567",
  ]);
});

test("cloneRepo uses HOME from ctx (not process env)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx({ home: "/custom-home" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  for (const call of deps.execFile.calls) {
    assert.equal(call[2].env.HOME, "/custom-home");
  }
});

test("cloneRepo sets GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM on the env", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  for (const call of deps.execFile.calls) {
    assert.equal(call[2].env.GIT_CONFIG_GLOBAL, PATHS.gitconfig);
    assert.equal(call[2].env.GIT_CONFIG_NOSYSTEM, "1");
  }
});

test("cloneRepo writes netrc and gitconfig in mode 0600", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  const writes = deps.fs.calls.filter((c) => c[0] === "writeFile");
  assert.equal(writes.length, 2);
  // writeFile signature is fs.writeFile(path, data, options) —
  // args[0] is path, args[1] is body, args[2] is options.
  for (const w of writes) {
    assert.equal(w[1][2].mode, 0o600, `expected mode 0600, got ${JSON.stringify(w[1][2])}`);
  }
  const paths = writes.map((w) => w[1][0]).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(paths, [PATHS.gitconfig, PATHS.netrc]);
});

test("cloneRepo writes credential file with the installation token in git-credential URL format", async () => {
  const deps = makeDeps();
  const ctx = makeCtx({ installationToken: "tok_xyz" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  const netrcWrite = deps.fs.calls.find(
    (c) => c[0] === "writeFile" && c[1][0] === PATHS.netrc,
  );
  const body = netrcWrite[1][1];
  // credential.helper=store reads the git-credential URL format, NOT
  // netrc. Writing netrc here would silently break auth because the
  // store helper would find no matching entry and git would fall
  // back to prompting on stdin (which the runner pod has no TTY for).
  // Equality in boolean form, not assert.equal/match on the body: a
  // mismatch must pin the exact expected body yet print only the fixed
  // message, never the credential line (and the token in it) into the
  // log (#1014). assert.equal with a message would still print the diff.
  assert.ok(
    body === "https://x-access-token:tok_xyz@github.com\n",
    "credential body must be exactly one git-credential URL line carrying the installation token",
  );
  // Belt and suspenders: the body must not contain netrc-only keys.
  assert.doesNotMatch(body, /^machine /m);
  assert.doesNotMatch(body, /^login /m);
  assert.doesNotMatch(body, /^password /m);
});

test("cloneRepo registers netrc + gitconfig + repoDir cleanup hooks", async () => {
  const cleanup = createCleanupRegistry({ errlog: () => {} });
  const unlinkCalls = [];
  const deps = {
    fs: {
      ...makeMockFs(),
      unlink: async (...args) => { unlinkCalls.push(args); },
    },
    execFile: makeMockExecFile(),
    paths: PATHS,
    cleanup,
    log: () => {},
  };
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  await cleanup.runAll();
  // Two unlinks registered (netrc + gitconfig); the repo dir rm was
  // called explicitly at the top, not via the cleanup registry.
  assert.equal(unlinkCalls.length, 2);
  assert.deepEqual(unlinkCalls.map((c) => c[0]).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), [PATHS.gitconfig, PATHS.netrc]);
});

test("cloneRepo clones at REVIEW_CLONE_DEPTH and matches the fetch depth (BOOP-111)", async () => {
  // The depth was 50, which is enough to diff but not enough to
  // answer "why is this here". REVIEW_CLONE_DEPTH carries the
  // measurements behind the value.
  assert.equal(REVIEW_CLONE_DEPTH, 200);

  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  const cloneArgs = deps.execFile.calls[0][1];
  const depthIdx = cloneArgs.indexOf("--depth");
  assert.ok(depthIdx > 0, "clone must pass --depth");
  assert.equal(cloneArgs[depthIdx + 1], String(REVIEW_CLONE_DEPTH));

  // The follow-up fetch must not be shallower than the clone, or
  // the two would fight and `git log` would still hit the window
  // edge. Both are 200 today; this asserts they agree.
  const fetchArgs = deps.execFile.calls[2][1];
  const fetchDepthIdx = fetchArgs.indexOf("--depth");
  assert.ok(fetchDepthIdx > 0, "fetch must pass --depth");
  assert.equal(
    Number(fetchArgs[fetchDepthIdx + 1]),
    REVIEW_CLONE_DEPTH,
    "fetch depth must match the clone depth",
  );
});

test("cloneRepo rejects unsafe refnames in ctx (defense in depth)", async () => {
  const deps = makeDeps();
  await assert.rejects(
    () => { const ctx = makeCtx({ prBaseRef: "--upload-pack=evil" }); return cloneRepo(ctx.installationToken, ctx, deps); },
    /unsafe PR_BASE_REF/,
  );
});

test("cloneRepo rejects unsafe head SHA", async () => {
  const deps = makeDeps();
  await assert.rejects(
    () => { const ctx = makeCtx({ prHeadSha: "not-a-sha" }); return cloneRepo(ctx.installationToken, ctx, deps); },
    /unsafe PR_HEAD_SHA/,
  );
});

// --- BOOP-6: LFS install + pull after checkout -------------------------

test("cloneRepo runs `git lfs install --local` after the clone (BOOP-6)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  // The install call sits at index 1 (immediately after the clone).
  // `--local` is the load-bearing flag: without it, `git lfs install`
  // would write to ~/.gitconfig and the filters would leak into the
  // next Job's clone on this runner pod.
  const installArgs = deps.execFile.calls[1][1];
  assert.deepEqual(installArgs, ["lfs", "install", "--local"]);
});

test("cloneRepo runs `git lfs install --local` with cwd locked to repoDir (BOOP-6)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  const installOpts = deps.execFile.calls[1][2];
  assert.equal(installOpts.cwd, PATHS.repoDir, "lfs install must run inside repoDir so .git/config is the target");
});

test("cloneRepo runs `git lfs install --local` with the same env as the clone (BOOP-6)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  const installOpts = deps.execFile.calls[1][2];
  assert.equal(installOpts.env.GIT_CONFIG_GLOBAL, PATHS.gitconfig);
  assert.equal(installOpts.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(installOpts.env.HOME, ctx.home);
});

test("cloneRepo runs `git diff --name-only <range>` to enumerate LFS paths (BOOP-7)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  // The diff enumeration call sits after the checkout at index 5
  // (clone=0, lfs install=1, fetch=2, checkout=3, local base
  // ref=4, diff=5). It is the first step of the BOOP-7 scoped
  // pull: without enumerating the diff paths, the runner cannot
  // decide which LFS objects to fetch.
  const diffArgs = deps.execFile.calls[5][1];
  assert.deepEqual(diffArgs, [
    "diff",
    "--name-only",
    "main...0123456789abcdef0123456789abcdef01234567",
  ]);
});

test("cloneRepo runs the LFS diff enumeration with cwd locked to repoDir (BOOP-7)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  const diffOpts = deps.execFile.calls[5][2];
  assert.equal(diffOpts.cwd, PATHS.repoDir);
});

test("cloneRepo skips the LFS pull when the diff has no paths (BOOP-7)", async () => {
  // Default mock execFile returns stdout="" for every call, so
  // `git diff --name-only` enumerates zero paths and the runner
  // skips the LFS pull entirely. The contract is "zero LFS network
  // calls on a diff with no LFS paths" (the ticket's exit
  // criterion).
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  // 6 calls total: clone, lfs install, fetch, checkout, local
  // base ref, diff. The only LFS-flavored call is `git lfs install
  // --local` at index 1 — there must be no `git lfs ls-files` and
  // no `git lfs pull --include=...` invocations after the diff.
  assert.equal(deps.execFile.calls.length, 6);
  const lfsCalls = deps.execFile.calls.filter((c) => c[1][0] === "lfs");
  assert.equal(lfsCalls.length, 1, "expected only `git lfs install --local`");
  assert.deepEqual(lfsCalls[0][1], ["lfs", "install", "--local"]);
});

test("cloneRepo falls back to full `git lfs pull` when the diff enumeration throws (BOOP-7)", async () => {
  // When the diff call itself throws (e.g. the diff range is
  // unreachable, which is rare but possible on a partial-clone
  // failure), the runner must NOT abort. It falls back to a full
  // pull so a non-LFS repo never sees a missing-binary error and
  // an LFS repo with a broken range still gets real bytes.
  const deps = makeDeps();
  const ctx = makeCtx();
  const origExec = deps.execFile;
  let callIdx = 0;
  const failingDiffExec = async (...args) => {
    const i = callIdx++;
    if (i === 5) {
      throw new Error("fatal: bad revision");
    }
    return origExec(...args);
  };
  failingDiffExec.calls = origExec.calls;
  deps.execFile = failingDiffExec;
  await cloneRepo(ctx.installationToken, ctx, deps);
  // After the diff throws, the fallback is a single `git lfs pull`
  // call with no include flag.
  const last = deps.execFile.calls[deps.execFile.calls.length - 1];
  assert.deepEqual(last[1], ["lfs", "pull"]);
  assert.equal(last[2].cwd, PATHS.repoDir);
  // O-4 fix: the fallback must use the same env as the clone so
  // the credential helper stays wired. A regression that passed
  // the wrong env (e.g. left GIT_CONFIG_GLOBAL unset) would
  // silently drop the credential file and the fallback would
  // fail with "could not read Username" once it tried to fetch
  // the LFS objects. Pin the env contract here.
  assert.equal(last[2].env.GIT_CONFIG_GLOBAL, PATHS.gitconfig);
  assert.equal(last[2].env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(last[2].env.HOME, ctx.home);
});

// B-1 fix: `git lfs install --local` is the first command after
// the clone. On the runtime image (no git-lfs package) it exits
// with `git: 'lfs' is not a git command` and throws. The pre-fix
// code let the throw propagate out of cloneRepo, aborting every
// review before the BOOP-7 fallback path could fire. The fix
// wraps the call in a try/catch that logs and proceeds; the
// subsequent lfsPathsFromDiff call decides whether to do a full
// pull or skip entirely.
test("cloneRepo continues when `git lfs install --local` fails (B-1, git-lfs not installed)", async () => {
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const deps = makeDeps({
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
  });
  const ctx = makeCtx();
  const origExec = deps.execFile;
  let callIdx = 0;
  const failingInstallExec = async (...args) => {
    const i = callIdx++;
    if (i === 1) {
      // Record the failing call before throwing so the test
      // can still inspect it in deps.execFile.calls (the mock
      // would otherwise miss it because the throw happens
      // before the wrapped fn gets a chance to push the call).
      origExec.calls.push(args);
      throw new Error("git: 'lfs' is not a git command");
    }
    return origExec(...args);
  };
  failingInstallExec.calls = origExec.calls;
  deps.execFile = failingInstallExec;
  // Must NOT throw — the failure is logged and the clone
  // continues to fetch + checkout + LFS lookup.
  await cloneRepo(ctx.installationToken, ctx, deps);
  // The install failure is logged so the operator chasing
  // "why is LFS not working on this image?" sees the answer.
  assert.ok(
    logs.some(
      (l) => l.stage === "clone" && /git lfs install --local failed/.test(l.msg),
    ),
    `expected a "git lfs install --local failed" log line, got ${JSON.stringify(logs)}`,
  );
  // The clone, fetch, checkout, and diff calls all still ran.
  const callArgs = deps.execFile.calls.map((c) => c[1]);
  assert.ok(
    callArgs.some((a) => a.includes("clone")),
    "expected a `git clone ...` call",
  );
  assert.ok(
    callArgs.some((a) => a.includes("fetch")),
    "expected a `git fetch ...` call",
  );
  assert.ok(
    callArgs.some((a) => a.includes("checkout")),
    "expected a `git checkout ...` call",
  );
});

// B-2 fix: when the lfs install guard fires (B-1) the clone
// continues, lfsPathsFromDiff returns [] (no LFS paths in the
// default mock), and the runner skips the LFS pull. The point
// of the test is the contract: a non-LFS repo must NOT abort
// even though the install call failed. The pre-fix code threw
// out of cloneRepo on the install failure regardless of whether
// the diff had any LFS paths.
test("cloneRepo skips LFS pull cleanly when install fails and diff has no LFS paths (B-1 + B-2)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  const origExec = deps.execFile;
  let callIdx = 0;
  const failingInstallExec = async (...args) => {
    const i = callIdx++;
    if (i === 1) {
      // Record-then-throw so the failing install attempt is
      // visible in deps.execFile.calls (the default mock
      // records via origExec, which is bypassed on the throw
      // path).
      origExec.calls.push(args);
      throw new Error("git: 'lfs' is not a git command");
    }
    return origExec(...args);
  };
  failingInstallExec.calls = origExec.calls;
  deps.execFile = failingInstallExec;
  await cloneRepo(ctx.installationToken, ctx, deps);
  // The default mock execFile returns stdout="" for every call,
  // so `git diff --name-only` enumerates zero paths and the
  // runner short-circuits the LFS pull. The total call count
  // is therefore clone=0, lfs install=1 (failing), fetch=2,
  // checkout=3, local base ref=4, diff=5 — exactly 6 calls, no
  // `git lfs ls-files` and no `git lfs pull --include=...`.
  assert.equal(deps.execFile.calls.length, 6);
  // Exactly one `git lfs` call: the failing install attempt.
  // No `git lfs ls-files` / `git lfs pull --include=...`.
  const lfsCalls = deps.execFile.calls.filter((c) => c[1][0] === "lfs");
  assert.equal(lfsCalls.length, 1, "expected exactly the install attempt");
  assert.deepEqual(lfsCalls[0][1], ["lfs", "install", "--local"]);
});

test("written gitconfig reads credentials from paths with shell metacharacters", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "boop git's $path-\"\\\r\n\t\b\u0001-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = { netrc: join(root, "netrc"), gitconfig: join(root, "gitconfig") };
  const cleanup = createCleanupRegistry({ errlog: () => {} });
  await writeCredentialFile("test-token", fsPromises, cleanup, paths);
  await writeGitconfig(fsPromises, cleanup, paths);
  try {
    const helper = execFileSync("git", ["config", "--file", paths.gitconfig, "--get", "credential.helper"], { encoding: "utf8" });
    assert.equal(helper.slice(0, -1), `store --file='${paths.netrc.replace(/'/g, `'\\''`)}'`);
    const result = execFileSync("git", ["credential", "fill"], {
      env: { ...cleanGitEnv(), GIT_CONFIG_GLOBAL: paths.gitconfig, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", HOME: root },
      input: "url=https://github.com\n\n",
      encoding: "utf8",
    });
    assert.ok(result.includes("password=test-token"));
  } finally {
    await cleanup.runAll();
  }
});

// --- E2E credential helper regression (QUB-116) ------------------------

test("credential.helper from gitconfig is active without -c override (regression: QUB-116)", async (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "qub-116-")));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const gitconfig = join(tmp, "gitconfig");
  const netrc = join(tmp, "netrc");

  writeFileSync(gitconfig, `[credential]\n\thelper = store --file=${netrc}\n`, "utf8");
  writeFileSync(netrc, "https://x-access-token:ghs_magic@github.com\n", "utf8");

  const env = {
    ...cleanGitEnv(),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    HOME: tmp,
  };

  // Without `-c credential.helper=`, git must find the store helper and
  // return the stored credentials from the gitconfig.
  const ok = execFileSync("git", ["credential", "fill"], {
    env,
    input: "url=https://github.com\n\n",
    encoding: "utf8",
  });
  assert.ok(ok.includes("password=ghs_magic"), "gitconfig helper must be active without -c override");

  // With `-c credential.helper=`, git must suppress the gitconfig helper
  // and fail when it falls through to terminal prompting.
  assert.throws(
    () => execFileSync("git", ["-c", "credential.helper=", "credential", "fill"], {
      env,
      input: "url=https://github.com\n\n",
      encoding: "utf8",
    }),
    /could not read/i,
    "-c credential.helper= must suppress the gitconfig helper",
  );
});

test("ambient git config and planted env secrets never reach git or failure output (#1014)", async (t) => {
  const plantedToken = "planted-token-value-1014";
  const plantedSecret = "planted-secret-value-1014";
  const saved = { ...process.env };
  process.env.GH_TOKEN = plantedToken;
  process.env.PLANTED_TOKEN = plantedToken;
  process.env.PLANTED_SECRET = plantedSecret;
  process.env.GIT_CONFIG_COUNT = "4";
  process.env.GIT_CONFIG_KEY_0 = "credential.https://github.com.helper";
  process.env.GIT_CONFIG_VALUE_0 = "!gh auth git-credential";
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  });

  // cloneRepo builds its git env from the poisoned ambient env. The
  // env handed to every git call must carry none of it.
  const deps = makeDeps();
  const ctx = makeCtx({ installationToken: "tok_fixture" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  const gitEnvs = deps.execFile.calls.map((c) => c[2].env);
  assert.ok(gitEnvs.length > 0);
  for (const env of gitEnvs) {
    assert.ok(!("GH_TOKEN" in env));
    assert.ok(!("PLANTED_TOKEN" in env));
    assert.ok(!("PLANTED_SECRET" in env));
    assert.ok(!("GIT_CONFIG_COUNT" in env));
    assert.ok(!("GIT_CONFIG_KEY_0" in env));
    assert.equal(env.GIT_CONFIG_GLOBAL, PATHS.gitconfig);
  }

  // A deliberately wrong comparison of that captured env formats an
  // AssertionError carrying the values it compared. The planted
  // values must not be among them, so no failing assertion in this
  // file can print an env secret.
  let envFailure = "";
  try {
    assert.equal(gitEnvs[0], "deliberately-wrong");
  } catch (err) {
    envFailure = String(err);
  }
  assert.ok(envFailure.length > 0, "the deliberate comparison must fail");
  assert.ok(!envFailure.includes(plantedToken));
  assert.ok(!envFailure.includes(plantedSecret));

  // Real git credential fill under the same poisoned ambient env,
  // through the cleaned env this file hands to git children: the
  // credential store, not the ambient helper, must answer.
  const tmp = mkdtempSync(join(tmpdir(), "boop-1014-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cleanup = createCleanupRegistry({ errlog: () => {} });
  const paths = { netrc: join(tmp, "netrc"), gitconfig: join(tmp, "gitconfig") };
  await writeCredentialFile("tok_fixture", fsPromises, cleanup, paths);
  await writeGitconfig(fsPromises, cleanup, paths);
  try {
    const result = execFileSync("git", ["credential", "fill"], {
      env: {
        ...cleanGitEnv(),
        GIT_CONFIG_GLOBAL: paths.gitconfig,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        HOME: tmp,
      },
      input: "url=https://github.com\n\n",
      encoding: "utf8",
    });
    assert.ok(result.includes("password=tok_fixture"), "credential store must win over ambient env");
    let credFailure = "";
    try {
      assert.ok(result.includes("password=tok_fixturewrong"));
    } catch (err) {
      credFailure = String(err);
    }
    assert.ok(credFailure.length > 0, "the deliberate credential comparison must fail");
    assert.ok(!credFailure.includes(plantedToken));
    assert.ok(!credFailure.includes(plantedSecret));
  } finally {
    await cleanup.runAll();
  }
});

test("env-scrub copies strip the same key classes (#1014 drift guard)", () => {
  // The strip predicate exists in three copies: stripAmbientGitEnv
  // (production, imported above), scripts/test-env-scrub.mjs (suite
  // startup), and the at-load scrub at the top of this file. The
  // first two are compared behaviorally: plant one key per class
  // plus controls, then assert both copies leave the same
  // survivors. The at-load copy already ran in this process and
  // cannot be re-run on planted keys, so its predicate text is
  // pinned against the scrub script's instead.
  const here = dirname(fileURLToPath(import.meta.url));
  const scrubPath = join(here, "..", "..", "scripts", "test-env-scrub.mjs");
  const planted: Record<string, string> = {
    GIT_CONFIG: "planted-1014",
    GIT_CONFIG_COUNT: "planted-1014",
    GIT_CONFIG_KEY_0: "planted-1014",
    GIT_CONFIG_VALUE_0: "planted-1014",
    GIT_CONFIG_GLOBAL: "planted-1014",
    GH_TOKEN: "planted-1014",
    PLANTED_TOKEN: "planted-1014",
    PLANTED_SECRET: "planted-1014",
    TOKEN: "planted-1014",
    MY_SECRET_KEY: "planted-1014",
    KEEP_ME_1014: "planted-1014",
  };
  const survivorsOf = (env: NodeJS.ProcessEnv) =>
    Object.keys(planted).filter((key) => key in env).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const expected = ["KEEP_ME_1014", "MY_SECRET_KEY", "TOKEN"];
  assert.deepEqual(survivorsOf(stripAmbientGitEnv(planted)), expected);

  const childOut = execFileSync(
    process.execPath,
    [
      "--import",
      scrubPath,
      "--eval",
      "console.log(JSON.stringify(Object.keys(process.env)))",
    ],
    {
      env: { PATH: process.env.PATH ?? "", ...planted },
      encoding: "utf8",
    },
  );
  const scrubbed = new Set(JSON.parse(childOut) as string[]);
  assert.deepEqual(
    Object.keys(planted).filter((key) => scrubbed.has(key)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    expected,
  );

  const fragments = [
    'key === "GIT_CONFIG"',
    'key.startsWith("GIT_CONFIG_")',
    'key.endsWith("_TOKEN")',
    'key.endsWith("_SECRET")',
  ];
  const scrubSource = readFileSync(scrubPath, "utf8");
  const thisSource = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const loadStart = thisSource.indexOf("#1014: this file spawns real git");
  const loadEnd = thisSource.indexOf("function cleanGitEnv");
  assert.ok(loadStart >= 0 && loadEnd > loadStart, "at-load scrub block not found");
  const loadBlock = thisSource.slice(loadStart, loadEnd);
  for (const fragment of fragments) {
    assert.ok(
      scrubSource.includes(fragment),
      `test-env-scrub.mjs lost predicate fragment: ${fragment}`,
    );
    assert.ok(
      loadBlock.includes(fragment),
      `at-load scrub lost predicate fragment: ${fragment}`,
    );
  }
});

// --- BOOP-15: tenant PVC cached path ---------------------------

test("cloneRepo takes the cached path when ctx.tenantRepo is set", async () => {
  // The receiver's BOOP-14 onboarding controller
  // populated the .git/ in the tenant PVC. The
  // runner's cached path: rev-parse (cache-hit
  // probe), set-url (refresh auth header), fetch,
  // checkout -B boop-review, LFS scoped pull.
  const deps = makeDeps();
  const ctx = makeCtx({
    tenantRepo: "acme/qubitquilt-boop",
    repoMountPath: "/work",
  });
  await cloneRepo(ctx.installationToken, ctx, deps);
  // Six calls: rev-parse, set-url, fetch, checkout, local base
  // ref, lfs diff. The clone + lfs install from the legacy
  // path are skipped because the cache hit.
  assert.equal(deps.execFile.calls.length, 6);
  // The mock captures `[bin, args, opts]` per call.
  const op = (i: number) => deps.execFile.calls[i][1] as string[];
  // rev-parse --git-dir detects the cache hit.
  assert.deepEqual(op(0), ["rev-parse", "--git-dir"]);
  // set-url refreshes the auth header so the cached
  // working tree's credential helper points at the
  // new install-token.
  assert.deepEqual(op(1), [
    "remote", "set-url", "origin",
    "https://github.com/qubitquilt/boop.git",
  ]);
  // fetch --prune --no-tags updates the remote-tracking
  // branch; the refspec write forces a fast-forward on
  // the boop-review side.
  assert.ok(op(2).includes("fetch"));
  assert.ok(op(2).includes("--prune"));
  assert.ok(op(2).includes("--no-tags"));
  // checkout -B boop-review moves the working tree to
  // the head SHA without clobbering the cached state.
  assert.deepEqual(op(3), [
    "checkout", "-B", "boop-review",
    "0123456789abcdef0123456789abcdef01234567",
  ]);
  // BOOP-385: the refspec above keeps the base in the
  // remote-tracking namespace, so a local ref has to point at it for
  // the bare base name to resolve.
  assert.deepEqual(op(4), [
    "rev-parse", "--verify", "--quiet",
    "refs/remotes/origin/main",
  ]);
});

test("cloneRepo falls back to clone when the tenant PVC is empty", async () => {
  // BOOP-15: the .git/ directory is missing because
  // BOOP-14's init Job has not yet populated the PVC.
  // rev-parse --git-dir throws; the cached branch
  // falls through to a single clone --no-checkout +
  // lfs install --local, then a fetch of the PR head
  // SHA by name and its checkout, then the LFS scoped
  // pull. The empty-PVC path skips set-url and the
  // branch fetch, but not the head fetch + checkout:
  // a full clone fetches branch tips only, so a PR
  // head that is no branch's tip is absent from the
  // clone, and --no-checkout leaves the tree empty
  // (#1540/#1460/#1461 cannot-scope runs).
  const deps = makeDeps();
  const ctx = makeCtx({
    tenantRepo: "acme/qubitquilt-boop",
    repoMountPath: "/work",
  });
  // Mock that fails rev-parse (idx 0) but succeeds
  // everything else. The empty-PVC branch's calls
  // record `[bin, args, opts]`.
  const calls: Array<[string, string[], unknown?]> = [];
  const execFile = ((_bin: string, args: string[]) => {
    calls.push([_bin, args]);
    if (args[0] === "rev-parse") {
      return Promise.reject(new Error("fatal: not a git repository"));
    }
    return Promise.resolve({ stdout: "", stderr: "" });
  }) as ExecFileLike & { calls: typeof calls };
  execFile.calls = calls;
  deps.execFile = execFile;
  await cloneRepo(ctx.installationToken, ctx, deps);
  // Empty-PVC fallback: rev-parse (probe, fails) +
  // clone --no-checkout + lfs install --local +
  // fetch of the head SHA + checkout -B boop-review +
  // local base ref + diff --name-only (the LFS scoped
  // pull's first step). The set-url + branch fetch are
  // skipped because the clone has already established
  // origin + every branch ref.
  assert.equal(calls.length, 7);
  // Index 0 is the rev-parse probe that fails and
  // triggers the fallback.
  assert.deepEqual(calls[0][1], ["rev-parse", "--git-dir"]);
  // Index 1 is the clone.
  assert.ok(calls[1][1].includes("clone"));
  assert.ok(calls[1][1].includes("--no-checkout"));
  // Index 2 is lfs install --local.
  assert.deepEqual(calls[2][1], ["lfs", "install", "--local"]);
  // Index 3 fetches the PR head SHA by name: the clone
  // above only fetched branch tips.
  assert.deepEqual(calls[3][1], [
    "fetch", "--no-tags", "origin", "--",
    "0123456789abcdef0123456789abcdef01234567",
  ]);
  // Index 4 checks the head out on the runner's branch.
  assert.deepEqual(calls[4][1], [
    "checkout", "-B", "boop-review",
    "0123456789abcdef0123456789abcdef01234567",
  ]);
  // Index 5 is the local base ref (BOOP-385).
  assert.deepEqual(calls[5][1], [
    "rev-parse", "--verify", "--quiet",
    "refs/remotes/origin/main",
  ]);
});

test("cloneRepo skips lfs install --local on the empty-PVC fallback when git-lfs is missing", async () => {
  // The BOOP-6 B-1 fallback applies to the empty-PVC
  // path too: a missing git-lfs binary does not abort
  // the init. The LFS scoped pull also catches the
  // missing-binary case (its own try/catch falls back
  // to a full pull that the runner never executes
  // because git-lfs is not installed).
  const deps = makeDeps();
  const ctx = makeCtx({
    tenantRepo: "acme/qubitquilt-boop",
    repoMountPath: "/work",
  });
  const calls: Array<[string, string[], unknown?]> = [];
  const execFile = ((_bin: string, args: string[]) => {
    calls.push([_bin, args]);
    if (args[0] === "rev-parse") {
      return Promise.reject(new Error("fatal: not a git repository"));
    }
    if (args[0] === "lfs") {
      return Promise.reject(new Error("git: 'lfs' is not a git command"));
    }
    return Promise.resolve({ stdout: "", stderr: "" });
  }) as ExecFileLike & { calls: typeof calls };
  execFile.calls = calls;
  deps.execFile = execFile;
  // Must not throw — the B-1 fallback swallows the
  // missing-git-lfs error and proceeds.
  await cloneRepo(ctx.installationToken, ctx, deps);
  // clone + (skipped lfs install) + (skipped lfs
  // diff) + (skipped ls-files). Three calls expected:
  // clone + diff --name-only + lfs fetch (full pull
  // fallback's first step).
  assert.ok(calls.length >= 2, `expected at least 2 calls, got ${calls.length}`);
});

test("cloneRepo uses cwd locked to repoDir for the cached branch", async () => {
  // The cached branch's git commands (rev-parse,
  // fetch, checkout, lfs diff) all run with cwd set
  // to repoDir. The set-url command is process-global
  // — running it with cwd is harmless and the runner
  // path keeps the cwd uniform so a future change
  // does not drift.
  const deps = makeDeps();
  const ctx = makeCtx({
    tenantRepo: "acme/qubitquilt-boop",
    repoMountPath: "/work",
  });
  await cloneRepo(ctx.installationToken, ctx, deps);
  for (let i = 0; i < deps.execFile.calls.length; i++) {
    const call = deps.execFile.calls[i];
    const args = call[1] as string[];
    const opts = call[2] as { cwd?: string } | undefined;
    assert.equal(opts?.cwd, "/work/repo", `call ${i} (${args.join(" ")}) cwd`);
  }
});

// --- BOOP-385: a stacked PR's base ref must resolve under its bare name

// The commit the fake git reports for the fetched base.
const BASE_SHA = "1111111111111111111111111111111111111111";

// A fake git that answers the calls `ensureLocalBaseRef` makes the way
// a real one does for a stacked PR: the fetched base resolves, the
// bare name does not, and HEAD is detached.
//
// It also answers the tenant-PVC cache probe. The probe asks
// `git rev-parse --git-dir`, and a failure there sends the cached path
// down the empty-PVC fallback instead — which is a different call site
// entirely, so a test that claims to cover the cached path has to
// answer it.
function makeBaseRefExec(
  overrides: {
    bareResolvesTo?: string;
    /** The fully qualified ref of the checked-out branch. */
    checkedOutRef?: string;
    headUnreadable?: boolean;
    baseProbeFails?: boolean;
    bareProbeFails?: boolean;
    baseAbsent?: boolean;
  } = {},
) {
  const calls: Array<[string, string[], unknown?]> = [];
  const fn = async (bin: string, args: string[], opts?: unknown) => {
    calls.push([bin, args, opts]);
    const a = args;
    if (a[0] === "rev-parse") {
      const rev = a[a.length - 1]!;
      if (rev === "--git-dir") {
        // The tenant-PVC cache probe: the .git/ directory is there.
        return { stdout: ".git", stderr: "" };
      }
      if (rev.startsWith("refs/remotes/origin/")) {
        if (overrides.baseProbeFails) {
          // A timeout, not an exit code. The old classification
          // rethrew only a numeric code, so a fixture with a numeric
          // one would have passed under both the old and the new
          // code and proved nothing.
          throw Object.assign(new Error("spawn ETIMEDOUT"), { code: "ETIMEDOUT" });
        }
        if (overrides.baseAbsent) {
          // The ref is not there: `rev-parse --verify` exits 1.
          throw Object.assign(new Error("fatal: ambiguous argument"), { code: 1 });
        }
        return { stdout: BASE_SHA, stderr: "" };
      }
      if (rev === "HEAD") {
        // `rev-parse --symbolic-full-name HEAD` answers with the
        // fully qualified ref; `--abbrev-ref HEAD` with the short
        // name. The two are answered differently on purpose: a
        // fixture that answered both the same way could not tell a
        // revert of one to the other.
        if (overrides.headUnreadable) {
          throw new Error("fatal: not a git repository");
        }
        const full = overrides.checkedOutRef ?? "HEAD";
        if (a[1] === "--abbrev-ref") {
          return { stdout: full.replace(/^refs\/heads\//, ""), stderr: "" };
        }
        return { stdout: full, stderr: "" };
      }
      if (overrides.bareResolvesTo) {
        return { stdout: overrides.bareResolvesTo, stderr: "" };
      }
      if (overrides.bareProbeFails) {
        // The sibling probe, failing the same way the fetched-base
        // probe does: a timeout, not an exit code.
        throw Object.assign(new Error("spawn ETIMEDOUT"), { code: "ETIMEDOUT" });
      }
      // The bare name does not resolve yet. `rev-parse --verify`
      // exits 1 for a revision that is not there.
      throw Object.assign(new Error("fatal: ambiguous argument"), { code: 1 });
    }
    return { stdout: "", stderr: "" };
  };
  fn.calls = calls;
  return fn;
}

test("cloneRepo points a local ref at the fetched base commit (BOOP-385)", async () => {
  // A PR based on a topic branch — every stacked PR — needs the bare
  // base name to resolve, because every diff and merge-base in the
  // pipeline names it bare. The clone writes the base into the
  // remote-tracking namespace only, so a local ref has to point at
  // the same commit.
  const execFile = makeBaseRefExec();
  const deps = makeDeps({ execFile });
  const ctx = makeCtx({ prBaseRef: "wave-b/durable-state" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  const updateRef = execFile.calls.find((c) => c[1][0] === "update-ref");
  assert.ok(updateRef, "expected a `git update-ref` call");
  assert.deepEqual(updateRef[1], [
    "update-ref",
    "refs/heads/wave-b/durable-state",
    BASE_SHA,
  ]);
  // It runs inside the repo, with the clone's env, so the credential
  // config and HOME stay wired.
  assert.equal((updateRef[2] as { cwd?: string }).cwd, PATHS.repoDir);
  assert.equal(
    (updateRef[2] as { env: Record<string, string> }).env.GIT_CONFIG_GLOBAL,
    PATHS.gitconfig,
  );
});

test("cloneRepo leaves the base ref alone when the bare name already resolves (BOOP-385)", async () => {
  // The default branch resolves on its own: `git clone` creates a
  // local branch for it. Writing one would be a no-op at best, and on
  // the empty-PVC path it would fail, because the working tree sits
  // on that branch.
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const execFile = makeBaseRefExec({ bareResolvesTo: BASE_SHA });
  const deps = makeDeps({
    execFile,
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
  });
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  assert.equal(
    execFile.calls.filter((c) => c[1][0] === "update-ref").length,
    0,
    "expected no `git update-ref` when the bare name already resolves",
  );
  // The skip says so, so an operator reading the log can tell that
  // the base resolved and no write was needed.
  assert.ok(
    logs.some(
      (l) => l.stage === "clone" && /already resolves under its bare name/.test(l.msg),
    ),
    `expected an "already resolves" log line, got ${JSON.stringify(logs)}`,
  );
});

test("cloneRepo leaves the base ref alone when it is the checked-out branch (BOOP-385)", async () => {
  // The runner's own `boop-review` branch is checked out on the
  // tenant-PVC path, and on the empty-PVC fallback the working tree
  // sits on the clone's default branch. Moving either would desync
  // the working tree from HEAD.
  //
  // The bare name resolves here, but to a different commit — the PR
  // head, not the base — so the "already resolves" check does not
  // short-circuit and the checked-out check has to.
  const execFile = makeBaseRefExec({
    bareResolvesTo: "2222222222222222222222222222222222222222",
    checkedOutRef: "refs/heads/boop-review",
  });
  const deps = makeDeps({ execFile });
  const ctx = makeCtx({ prBaseRef: "boop-review" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  assert.equal(
    execFile.calls.filter((c) => c[1][0] === "update-ref").length,
    0,
    "expected no `git update-ref` for the checked-out branch",
  );
});

test("cloneRepo leaves the base ref alone when HEAD cannot be read (BOOP-385)", async () => {
  // The state of the working tree is unknown, so the write is
  // skipped. A write that lands on the wrong branch is worse than a
  // diff that degrades.
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const execFile = makeBaseRefExec({ headUnreadable: true });
  const deps = makeDeps({
    execFile,
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
  });
  const ctx = makeCtx({ prBaseRef: "topic" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  assert.equal(
    execFile.calls.filter((c) => c[1][0] === "update-ref").length,
    0,
    "expected no `git update-ref` when HEAD cannot be read",
  );
  assert.ok(
    logs.some((l) => l.stage === "clone" && /could not read HEAD/.test(l.msg)),
    `expected a "could not read HEAD" log line, got ${JSON.stringify(logs)}`,
  );
});

test("cloneRepo names the real cause when the base probe fails (BOOP-385)", async () => {
  // "the base was never fetched" and "git failed while looking" are
  // different facts, and this log line is the only signal the run
  // gives that the diff may be wrong.
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const execFile = makeBaseRefExec({ baseProbeFails: true });
  const deps = makeDeps({
    execFile,
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
  });
  const ctx = makeCtx({ prBaseRef: "topic" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  assert.ok(
    !logs.some((l) => /base ref was not fetched/.test(l.msg)),
    `the probe did not fail, so that message must not appear: ${JSON.stringify(logs)}`,
  );
  assert.ok(
    logs.some(
      (l) => l.stage === "clone" && /could not read the fetched base ref/.test(l.msg),
    ),
    `expected a "could not read the fetched base ref" log line, got ${JSON.stringify(logs)}`,
  );
  // No write was attempted, so the message must not claim one was.
  assert.ok(
    !logs.some((l) => /could not create a local base ref/.test(l.msg)),
    `no write was attempted, so that message must not appear: ${JSON.stringify(logs)}`,
  );
});

test("cloneRepo names the real cause when the bare-name probe fails (BOOP-385)", async () => {
  // The sibling of the fetched-base probe: the base is there, but
  // asking whether the bare name resolves fails. That is its own
  // cause, and the log has to name it rather than borrow the other
  // probe's line.
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const execFile = makeBaseRefExec({ bareProbeFails: true });
  const deps = makeDeps({
    execFile,
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
  });
  const ctx = makeCtx({ prBaseRef: "topic" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  assert.ok(
    logs.some(
      (l) => l.stage === "clone" && /could not read the base ref/.test(l.msg),
    ),
    `expected a "could not read the base ref" log line, got ${JSON.stringify(logs)}`,
  );
  assert.ok(
    !logs.some((l) => /could not read the fetched base ref/.test(l.msg)),
    `the fetched-base probe did not fail, so that line must not appear: ${JSON.stringify(logs)}`,
  );
  assert.equal(
    execFile.calls.filter((c) => c[1][0] === "update-ref").length,
    0,
    "expected no `git update-ref` when the bare-name probe failed",
  );
});

test("cloneRepo says so when the base ref was never fetched (BOOP-385)", async () => {
  // The ref is simply not there: exit code 1 from `rev-parse
  // --verify`. That is a different fact from a failure, and the log
  // has to tell them apart.
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const execFile = makeBaseRefExec({ baseAbsent: true });
  const deps = makeDeps({
    execFile,
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
  });
  const ctx = makeCtx({ prBaseRef: "topic" });
  await cloneRepo(ctx.installationToken, ctx, deps);
  assert.ok(
    logs.some(
      (l) => l.stage === "clone" && /base ref was not fetched/.test(l.msg),
    ),
    `expected a "base ref was not fetched" log line, got ${JSON.stringify(logs)}`,
  );
  assert.equal(
    execFile.calls.filter((c) => c[1][0] === "update-ref").length,
    0,
    "expected no `git update-ref` when the base was never fetched",
  );
});

test("cloneRepo points a local ref at the fetched base commit on the tenant-PVC path (BOOP-385)", async () => {
  // The cached path keeps the base in the remote-tracking namespace
  // on purpose, so it needs the write too. The working tree sits on
  // the runner's own `boop-review` branch, which is not the base, so
  // the write goes ahead.
  const execFile = makeBaseRefExec({ checkedOutRef: "refs/heads/boop-review" });
  const deps = makeDeps({ execFile });
  const ctx = makeCtx({
    prBaseRef: "topic",
    tenantRepo: "acme/qubitquilt-boop",
    repoMountPath: "/work",
  });
  await cloneRepo(ctx.installationToken, ctx, deps);
  // The cached path is the one that re-binds the remote URL; the
  // empty-PVC fallback does not. Without this the test would pass
  // while driving the other call site.
  assert.ok(
    execFile.calls.some((c) => c[1][0] === "remote" && c[1][1] === "set-url"),
    "expected the cached path's `git remote set-url` call",
  );
  const updateRef = execFile.calls.find((c) => c[1][0] === "update-ref");
  assert.ok(updateRef, "expected a `git update-ref` call on the tenant-PVC path");
  assert.deepEqual(updateRef[1], [
    "update-ref",
    "refs/heads/topic",
    BASE_SHA,
  ]);
  // The write comes after the checkout of the head SHA, so it is the
  // cached path's own call and not the fallback's.
  const checkoutIdx = execFile.calls.findIndex(
    (c) => c[1][0] === "checkout" && c[1][1] === "-B",
  );
  const updateIdx = execFile.calls.findIndex((c) => c[1][0] === "update-ref");
  assert.ok(
    checkoutIdx > -1 && updateIdx > checkoutIdx,
    `expected the update-ref after the checkout, got checkout at ${checkoutIdx} and update-ref at ${updateIdx}`,
  );
});

test("cloneRepo leaves the base ref alone on the tenant-PVC path when it is the checked-out branch (BOOP-385)", async () => {
  // A pull request whose base branch carries the same name as the
  // runner's own branch: the bare name resolves, but to the PR head
  // rather than to the base, and the branch is checked out.
  const execFile = makeBaseRefExec({
    bareResolvesTo: "2222222222222222222222222222222222222222",
    checkedOutRef: "refs/heads/boop-review",
  });
  const deps = makeDeps({ execFile });
  const ctx = makeCtx({
    prBaseRef: "boop-review",
    tenantRepo: "acme/qubitquilt-boop",
    repoMountPath: "/work",
  });
  await cloneRepo(ctx.installationToken, ctx, deps);
  assert.equal(
    execFile.calls.filter((c) => c[1][0] === "update-ref").length,
    0,
    "expected no `git update-ref` on the tenant-PVC path either",
  );
});

test("cloneRepo survives a failure to create the local base ref (BOOP-385)", async () => {
  // The ref is a convenience, not a precondition. A PR based on the
  // default branch already resolves, and a review must never fail
  // over a missing local ref.
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const baseRefExec = makeBaseRefExec();
  const failingExec = async (bin: string, args: string[], opts?: unknown) => {
    if (args[0] === "update-ref") {
      baseRefExec.calls.push([bin, args, opts]);
      throw new Error("fatal: cannot lock ref 'refs/heads/topic'");
    }
    return baseRefExec(bin, args, opts);
  };
  failingExec.calls = baseRefExec.calls;
  const deps = makeDeps({
    execFile: failingExec,
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
  });
  const ctx = makeCtx({ prBaseRef: "topic" });
  // Must NOT throw.
  await cloneRepo(ctx.installationToken, ctx, deps);
  assert.ok(
    logs.some(
      (l) => l.stage === "clone" && /could not create a local base ref/.test(l.msg),
    ),
    `expected a "could not create a local base ref" log line, got ${JSON.stringify(logs)}`,
  );
  // The clone still got as far as the LFS diff enumeration.
  assert.ok(
    baseRefExec.calls.some((c) => c[1][0] === "diff"),
    "expected the LFS diff enumeration to still run",
  );
});

// A repo whose base branch is not the default branch, cloned the way
// the runner clones: a shallow `--no-single-branch` clone, then a
// depth-200 fetch of the base ref and the head SHA.
//
// The shape is a stacked PR: `topic` is the base branch the PR
// targets, and the head SHA sits on a different branch that forked
// from it. The merge base of the two is the base branch's tip, which
// is what makes `base...head` mean "what this PR changed".
function stackedBaseRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "boop-stacked-")));
  const work = join(root, "work");
  const origin = join(root, "origin.git");
  mkdirSync(work);
  execFileSync("git", ["init", "-q", "--bare", origin]);
  const g = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd: work,
      encoding: "utf8",
      env: {
        ...cleanGitEnv(),
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.name", "t");
  g("config", "user.email", "t@example.com");
  writeFileSync(join(work, "f.txt"), "one\n");
  g("add", ".");
  g("commit", "-qm", "base");
  // The base branch the PR targets. It is not the default branch.
  g("checkout", "-qb", "topic");
  writeFileSync(join(work, "f.txt"), "one\ntwo\n");
  g("add", ".");
  g("commit", "-qm", "base branch work");
  // The PR's own branch, forked from the base branch.
  g("checkout", "-qb", "pr-branch");
  writeFileSync(join(work, "f.txt"), "one\ntwo\nthree\n");
  g("add", ".");
  g("commit", "-qm", "pr work");
  const head = g("rev-parse", "HEAD");
  const baseTip = g("rev-parse", "topic");
  g("checkout", "-q", "main");
  g("push", "-q", origin, "main", "topic", "pr-branch");
  return { root, origin, head, baseTip };
}

test("a stacked PR's base ref resolves under its bare name after the real clone (BOOP-385)", async (t) => {
  const { root, origin, head, baseTip } = stackedBaseRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, "clone");
  const c = (...args: string[]): string =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8", env: cleanGitEnv() }).trim();

  // The real `cloneRepo`, against a local bare origin. The `repoUrl`
  // seam is what makes this possible: without it the clone would
  // reach for github.com.
  const deps = {
    fs: fsPromises,
    execFile: execFileAsync as unknown as ExecFileLike,
    paths: { repoDir, netrc: join(root, "netrc"), gitconfig: join(root, "gitconfig") },
    cleanup: createCleanupRegistry({ errlog: () => {} }),
    log: () => {},
    repoUrl: `file://${origin}`,
  };
  const ctx = { ...makeCtx(), prBaseRef: "topic", prHeadSha: head, home: root };
  await cloneRepo(ctx.installationToken, ctx, deps);

  // The bare base name now resolves, and the range means what the
  // pipeline needs it to mean: the change this PR made.
  assert.equal(c("diff", "--name-only", "topic...HEAD"), "f.txt");
  // The merge base is the base branch's tip, not some other commit.
  assert.equal(c("merge-base", "topic", head), baseTip);
  // And the local ref points at exactly the fetched base commit.
  assert.equal(c("rev-parse", "topic"), baseTip);
});

// A repo whose PR head exists only under a pull ref, the way GitHub
// keeps it: `main` is the only branch in the bare origin, and the
// head commit is reachable only from refs/pull/1540/head. A plain
// clone — the empty-PVC fallback's `clone --no-checkout` — fetches
// branch tips only, so the head object never arrives. The bare
// origin allows fetching a reachable SHA by name, as GitHub does
// for a PR head (the plain clone path fetches the head SHA that
// way on every run).
function pullRefOnlyHeadRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "boop-empty-pvc-")));
  const work = join(root, "work");
  const origin = join(root, "origin.git");
  mkdirSync(work);
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["config", "uploadpack.allowReachableSHA1InWant", "true"], {
    cwd: origin,
  });
  const g = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd: work,
      encoding: "utf8",
      env: {
        ...cleanGitEnv(),
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.name", "t");
  g("config", "user.email", "t@example.com");
  writeFileSync(join(work, "f.txt"), "one\n");
  g("add", ".");
  g("commit", "-qm", "base");
  const baseTip = g("rev-parse", "HEAD");
  g("checkout", "-qb", "pr-branch");
  writeFileSync(join(work, "f.txt"), "one\ntwo\n");
  g("add", ".");
  g("commit", "-qm", "pr work");
  const head = g("rev-parse", "HEAD");
  g("checkout", "-q", "main");
  // Only `main` becomes a branch in the origin. The PR head is
  // published under its pull ref alone, exactly the shape the
  // #1540/#1460/#1461 cannot-scope runs hit.
  g("push", "-q", origin, "main");
  g("push", "-q", origin, `${head}:refs/pull/1540/head`);
  return { root, origin, head, baseTip };
}

// The empty-PVC fallback (#1540): the clone alone left the head SHA
// unfetched (`git diff main...<head>` died with "Invalid symmetric
// difference") and the working tree empty. After the fallback the
// scope range must resolve and the tree must sit at the head.
test("empty-PVC fallback fetches a PR head that is no branch tip and checks it out (#1540)", async (t) => {
  const { root, origin, head, baseTip } = pullRefOnlyHeadRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, "clone");
  // The empty tenant-PVC mount the fallback clones into.
  mkdirSync(repoDir);
  const c = (...args: string[]): string =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8", env: cleanGitEnv() }).trim();

  const deps = {
    fs: fsPromises,
    execFile: execFileAsync as unknown as ExecFileLike,
    paths: { repoDir, netrc: join(root, "netrc"), gitconfig: join(root, "gitconfig") },
    cleanup: createCleanupRegistry({ errlog: () => {} }),
    log: () => {},
    repoUrl: `file://${origin}`,
  };
  const ctx = {
    ...makeCtx({
      tenantRepo: "acme/qubitquilt-boop",
      repoMountPath: root,
    }),
    prBaseRef: "main",
    prHeadSha: head,
    home: root,
  };
  await cloneRepo(ctx.installationToken, ctx, deps);

  // The scope range resolves: main is the base the clone created,
  // and the head SHA arrived by name.
  assert.equal(c("diff", "--name-only", `main...${head}`), "f.txt");
  assert.equal(c("rev-parse", "main"), baseTip);
  // And the working tree sits at the PR head, not empty on the
  // clone's default branch.
  assert.equal(c("rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(repoDir, "f.txt"), "utf8"), "one\ntwo\n");
});


// --- BOOP-302: range-diff over synthetic squash commits ----------------

function rangeDiffRepo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "boop-rdiff-")));
  const g = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...cleanGitEnv(),
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.name", "t");
  g("config", "user.email", "t@example.com");
  return { dir, g };
}

const reviewDeltaExec = (async (cmd: string, args: string[], opts?: Record<string, unknown>) => {
  return execFileAsync(cmd, args, opts as Parameters<typeof execFileAsync>[2]);
}) as unknown as import("../types.ts").ExecFileLike;

test("postProcessRangeDiff drops synthetic commit metadata and keeps file/hunk headers", () => {
  const raw = [
    "1:  abc1234 ! 1:  def5678 boop-range-diff",
    "    @@ Metadata",
    "     Author: t <t@example.com>",
    "      ## Commit message ##",
    "    -    boop-range-diff",
    "    +    boop-range-diff",
    "    ## src/a.ts ##",
    "    @@ -1,3 +1,3 @@",
    "       const x = 1;",
    "     -const y = 2;",
    "     +const y = 3;",
  ].join("\n");
  assert.equal(
    postProcessRangeDiff(raw),
    [
      "## src/a.ts ##",
      "@@ -1,3 +1,3 @@",
      "  const x = 1;",
      "-const y = 2;",
      "+const y = 3;",
    ].join("\n"),
  );
});

test("reviewDelta is empty when a rebase changed no PR content", async () => {
  const { dir, g } = rangeDiffRepo();
  try {
    writeFileSync(join(dir, "f.txt"), "one\ntwo\nthree\n");
    g("add", ".");
    g("commit", "-qm", "base");
    g("checkout", "-qb", "pr");
    writeFileSync(join(dir, "f.txt"), "one\ntwo changed\nthree\n");
    g("commit", "-qam", "change");
    const previous = g("rev-parse", "HEAD");
    // Base advances under the PR, then the PR is rebased onto it.
    g("checkout", "-q", "main");
    writeFileSync(join(dir, "noise.txt"), "base noise\n");
    g("add", ".");
    g("commit", "-qm", "base noise");
    g("checkout", "-q", "pr");
    g("rebase", "-q", "main");
    const head = g("rev-parse", "HEAD");
    const delta = await reviewDelta(
      {
        repoDir: dir,
        prBaseRef: "main",
        prHeadSha: head,
        previousHeadSha: previous,
        checkpointAllowsNarrowing: true,
      },
      reviewDeltaExec,
    );
    assert.equal(delta.status, "empty", delta.reason);
    assert.equal(delta.text, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reviewDelta is empty when a squash preserves the PR patch", async () => {
  const { dir, g } = rangeDiffRepo();
  try {
    writeFileSync(join(dir, "f.txt"), "one\ntwo\nthree\n");
    g("add", ".");
    g("commit", "-qm", "base");
    g("checkout", "-qb", "pr");
    writeFileSync(join(dir, "f.txt"), "one\ntwo changed\nthree\n");
    g("commit", "-qam", "one");
    writeFileSync(join(dir, "f.txt"), "one\ntwo changed\nthree\nfour\n");
    g("commit", "-qam", "two");
    const previous = g("rev-parse", "HEAD");
    // A single squashed commit with the same final tree.
    g("checkout", "-qb", "squashed", "main");
    g("checkout", "pr", "--", ".");
    g("commit", "-qam", "squashed");
    const head = g("rev-parse", "HEAD");
    const delta = await reviewDelta(
      {
        repoDir: dir,
        prBaseRef: "main",
        prHeadSha: head,
        previousHeadSha: previous,
        checkpointAllowsNarrowing: true,
      },
      reviewDeltaExec,
    );
    assert.equal(delta.status, "empty", delta.reason);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reviewDelta shows the post-rebase content change and no base-branch noise", async () => {
  const { dir, g } = rangeDiffRepo();
  try {
    writeFileSync(join(dir, "f.txt"), "one\ntwo\nthree\n");
    g("add", ".");
    g("commit", "-qm", "base");
    g("checkout", "-qb", "pr");
    writeFileSync(join(dir, "f.txt"), "one\ntwo changed\nthree\n");
    g("commit", "-qam", "change");
    const previous = g("rev-parse", "HEAD");
    g("checkout", "-q", "main");
    writeFileSync(join(dir, "noise.txt"), "base noise\n");
    g("add", ".");
    g("commit", "-qm", "base noise");
    g("checkout", "-q", "pr");
    g("rebase", "-q", "main");
    writeFileSync(join(dir, "f.txt"), "one\ntwo changed again\nthree\n");
    g("commit", "-qam", "follow-up");
    const head = g("rev-parse", "HEAD");
    const delta = await reviewDelta(
      {
        repoDir: dir,
        prBaseRef: "main",
        prHeadSha: head,
        previousHeadSha: previous,
        checkpointAllowsNarrowing: true,
      },
      reviewDeltaExec,
    );
    assert.equal(delta.status, "available", delta.reason);
    assert.match(delta.text, /@@ f\.txt/);
    assert.match(delta.text, /\+two changed again/);
    assert.doesNotMatch(delta.text, /noise\.txt/);
    assert.doesNotMatch(delta.text, /base noise/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reviewDelta is unavailable when the checkpoint did not permit narrowing", async () => {
  const delta = await reviewDelta(
    {
      repoDir: "/does/not/matter",
      prBaseRef: "main",
      prHeadSha: "bbbbbbb",
      previousHeadSha: "aaaaaaa",
      checkpointAllowsNarrowing: false,
    },
    reviewDeltaExec,
  );
  assert.equal(delta.status, "unavailable");
  assert.match(delta.reason ?? "", /narrowing not permitted/);
});

test("reviewDelta is unavailable when git cannot resolve the range", async () => {
  const { dir } = rangeDiffRepo();
  try {
    const delta = await reviewDelta(
      {
        repoDir: dir,
        prBaseRef: "main",
        prHeadSha: "bbbbbbb",
        previousHeadSha: "aaaaaaa",
        checkpointAllowsNarrowing: true,
      },
      reviewDeltaExec,
    );
    assert.equal(delta.status, "unavailable");
    assert.ok(delta.reason && delta.reason.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reviewDelta reports a removed PR change as available, not empty (BOOP-302 B1)", async () => {
  const { dir, g } = rangeDiffRepo();
  try {
    writeFileSync(join(dir, "f.txt"), "one\ntwo\n## heading\n@@ not a hunk\nthree\n");
    g("add", ".");
    g("commit", "-qm", "base");
    g("checkout", "-qb", "pr");
    writeFileSync(join(dir, "f.txt"), "one\ntwo\n## heading\n@@ not a hunk\nthree\nfour\n");
    g("commit", "-qam", "add");
    const previous = g("rev-parse", "HEAD");
    // The author reverts the whole change; the new patch is empty.
    writeFileSync(join(dir, "f.txt"), "one\ntwo\n## heading\n@@ not a hunk\nthree\n");
    g("commit", "-qam", "remove");
    const head = g("rev-parse", "HEAD");
    const delta = await reviewDelta(
      {
        repoDir: dir,
        prBaseRef: "main",
        prHeadSha: head,
        previousHeadSha: previous,
        checkpointAllowsNarrowing: true,
      },
      reviewDeltaExec,
    );
    assert.equal(delta.status, "available", delta.reason);
    assert.match(delta.text, /## f\.txt ##/);
    assert.match(delta.text, /^-four$/m);
    // A context line that starts with a Markdown heading must stay
    // context, not become a fabricated file header.
    assert.match(delta.text, /^ ## heading$/m);
    assert.match(delta.text, /^ @@ not a hunk$/m);
    assert.equal(
      (delta.text.match(/^## f\.txt ##$/gm) ?? []).length,
      1,
      "the only file header is the real one",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- countDiffHunks (BOOP-309) ----------------------------------------

test("countDiffHunks counts the hunk headers in the diff", async () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,0 +11,3 @@",
    "+added one",
    "@@ -100,0 +104,1 @@",
    "+added later",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -5,0 +6,1 @@",
    "+added",
  ].join("\n");
  const hunks = await countDiffHunks(
    (async () => ({ stdout: diff, exitCode: 0 })) as never,
    "/work/repo",
    "main...head",
  );
  assert.equal(hunks, 3);
});

test("countDiffHunks is null on a git failure", async () => {
  // Null, not zero: zero satisfies every band's hunk limit, so a
  // failed count read as "no hunks" would route a large diff to
  // the cheapest band.
  const hunks = await countDiffHunks(
    (async () => {
      throw new Error("git failed");
    }) as never,
    "/work/repo",
    "main...head",
  );
  assert.equal(hunks, null);
});

test("countDiffHunks is null on a non-zero exit", async () => {
  const hunks = await countDiffHunks(
    (async () => ({ stdout: "", exitCode: 1 })) as never,
    "/work/repo",
    "main...head",
  );
  assert.equal(hunks, null);
});

test("countDiffHunks refuses an unsafe range without spawning", async () => {
  let spawned = false;
  const hunks = await countDiffHunks(
    (async () => {
      spawned = true;
      return { stdout: "", exitCode: 0 };
    }) as never,
    "/work/repo",
    "--upload-pack=evil",
  );
  assert.equal(hunks, null);
  assert.equal(spawned, false);
});
