import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createCleanupRegistry, cloneRepo } from "./git.ts";

const PATHS = {
  repoDir: "/work/repo",
  // configSrc is the runner-config ConfigMap mount — kept
  // because buildBoopPrompt reads skill files from there. The
  // writable opencode-* paths and the configDir/materializeConfig
  // setup are gone (QUB-98).
  configSrc: "/home/opencode/.config/opencode",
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
  assert.deepEqual(calls.sort(), ["a", "b", "c"]);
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
    home: "/home/opencode",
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

test("cloneRepo runs clone, lfs install, fetch, checkout, and lfs pull in order", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  // BOOP-200 added two calls: `git lfs install --local` after the
  // clone and `git lfs pull` after the checkout. Pre-BOOP-200 this
  // test asserted 3 calls; post it asserts 5.
  assert.equal(deps.execFile.calls.length, 5);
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
  // `git lfs pull` runs after the checkout so the working tree
  // holds real bytes, not pointer text.
  assert.ok(op(4).includes("lfs"));
  assert.ok(op(4).includes("pull"));
});

test("cloneRepo uses `git fetch origin -- <refs>` (positional refs after `--`)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  // BOOP-200 inserted `git lfs install --local` at index 1, so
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
  // BOOP-200 inserted `git lfs install --local` at index 1, so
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
  // BOOP-200 inserted `git lfs install --local` at index 1 and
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
  const paths = writes.map((w) => w[1][0]).sort();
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
  assert.match(body, /^https:\/\/x-access-token:tok_xyz@github\.com\n$/);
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
  assert.deepEqual(unlinkCalls.map((c) => c[0]).sort(), [PATHS.gitconfig, PATHS.netrc]);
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

// --- BOOP-200: LFS install + pull after checkout -------------------------

test("cloneRepo runs `git lfs install --local` after the clone (BOOP-200)", async () => {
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

test("cloneRepo runs `git lfs install --local` with cwd locked to repoDir (BOOP-200)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  const installOpts = deps.execFile.calls[1][2];
  assert.equal(installOpts.cwd, PATHS.repoDir, "lfs install must run inside repoDir so .git/config is the target");
});

test("cloneRepo runs `git lfs install --local` with the same env as the clone (BOOP-200)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  const installOpts = deps.execFile.calls[1][2];
  assert.equal(installOpts.env.GIT_CONFIG_GLOBAL, PATHS.gitconfig);
  assert.equal(installOpts.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(installOpts.env.HOME, ctx.home);
});

test("cloneRepo runs `git lfs pull` after the checkout (BOOP-200)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  // lfs pull is the last call (index 4). It runs after the checkout
  // so the working tree the LLM reads holds real bytes instead of
  // LFS pointer text.
  const pullArgs = deps.execFile.calls[4][1];
  assert.deepEqual(pullArgs, ["lfs", "pull"]);
});

test("cloneRepo runs `git lfs pull` with cwd locked to repoDir (BOOP-200)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  const pullOpts = deps.execFile.calls[4][2];
  assert.equal(pullOpts.cwd, PATHS.repoDir);
});

test("cloneRepo runs `git lfs pull` with the same env as the clone (BOOP-200)", async () => {
  const deps = makeDeps();
  const ctx = makeCtx();
  await cloneRepo(ctx.installationToken, ctx, deps);
  const pullOpts = deps.execFile.calls[4][2];
  assert.equal(pullOpts.env.GIT_CONFIG_GLOBAL, PATHS.gitconfig);
  assert.equal(pullOpts.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(pullOpts.env.HOME, ctx.home);
});

test("cloneRepo fails loudly when `git lfs install` is unavailable (BOOP-200)", async () => {
  // The production contract is "the runner image has git-lfs";
  // when it does not, the clone must surface the missing-binary
  // failure rather than silently producing pointer-text reviews.
  const deps = makeDeps();
  // Make the lfs install call throw (e.g. "git: 'lfs' is not a
  // git command").
  const origExec = deps.execFile;
  let callIdx = 0;
  const failingExec = async (...args) => {
    const i = callIdx++;
    if (i === 1) {
      throw new Error("git: 'lfs' is not a git command");
    }
    return origExec(...args);
  };
  failingExec.calls = origExec.calls;
  deps.execFile = failingExec;
  await assert.rejects(
    () => cloneRepo(makeCtx().installationToken, makeCtx(), deps),
    /lfs.*is not a git command/,
  );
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
    ...process.env,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: tmp,
  };

  // Without `-c credential.helper=`, git must find the store helper and
  // return the stored credentials from the gitconfig.
  const ok = execFileSync("git", ["credential", "fill"], {
    env,
    input: "url=https://github.com\n\n",
    encoding: "utf8",
  });
  assert.match(ok, /password=ghs_magic/, "gitconfig helper must be active without -c override");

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
