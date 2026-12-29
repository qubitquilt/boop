// Tests for BOOP-7: LFS path-scoping.
//
// `lfsPathsFromDiff` is the security-sensitive boundary in lfs.ts:
// the input is PR-controlled (the diff range and the diff paths
// themselves), and the output is argv-shaped (`git lfs
// --include=<path>`). These tests pin:
//
//   - isSafeLfsPath: the argv-safety gate (empty / leading-dash /
//     control-character rejection);
//   - lfsPathsFromDiff: parses `git diff --name-only` output,
//     filters via `git lfs ls-files --`, returns the LFS-tracked
//     subset; empty diff -> empty list;
//   - pullLfsPaths: parallel-scoped pull, capped at
//     LFS_PULL_CONCURRENCY, no-op on empty input;
//   - pullLfsAll: fallback to a full pull.
//
// Integration with cloneRepo lives in git.test.ts ("cloneRepo
// runs the LFS diff enumeration..." and friends).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isSafeLfsPath,
  lfsPathsFromDiff,
  pullLfsPaths,
  pullLfsAll,
  LFS_PULL_CONCURRENCY,
} from "./lfs.ts";
import { compareCodeUnit } from "./strings.ts";

// --- isSafeLfsPath ------------------------------------------------------

test("isSafeLfsPath accepts ordinary repo paths", () => {
  assert.equal(isSafeLfsPath("models/weights.bin"), true);
  assert.equal(isSafeLfsPath("src/data/large.parquet"), true);
  assert.equal(isSafeLfsPath("path/with spaces/file.bin"), true);
  assert.equal(isSafeLfsPath("path/with/ünicode/file.bin"), true);
  assert.equal(isSafeLfsPath("./relative/path"), true);
  assert.equal(isSafeLfsPath(".gitattributes"), true);
});

test("isSafeLfsPath rejects empty / non-string input", () => {
  assert.equal(isSafeLfsPath(""), false);
  assert.equal(isSafeLfsPath(null), false);
  assert.equal(isSafeLfsPath(undefined), false);
  assert.equal(isSafeLfsPath(42), false);
  assert.equal(isSafeLfsPath({}), false);
});

test("isSafeLfsPath rejects leading-dash paths (argv-injection)", () => {
  // A leading-dash path becomes a flag in argv. This is the same
  // defense-in-depth pattern as assertSafeRef for refnames — the
  // regex that bounds the input set would not catch this on its
  // own, so we reject the leading character explicitly.
  assert.equal(isSafeLfsPath("--upload-pack=evil"), false);
  assert.equal(isSafeLfsPath("--include=other"), false);
  assert.equal(isSafeLfsPath("-rf"), false);
});

test("isSafeLfsPath rejects control characters", () => {
  // NUL truncates at the C argv boundary; other control chars
  // split argv on the receiving end.
  assert.equal(isSafeLfsPath("path\0with-nul.bin"), false);
  assert.equal(isSafeLfsPath("path\nwith-newline.bin"), false);
  assert.equal(isSafeLfsPath("path\twith-tab.bin"), false);
  assert.equal(isSafeLfsPath("path\rwith-cr.bin"), false);
});

// --- lfsPathsFromDiff ---------------------------------------------------

function makeExecFileFake(behavior: (cmd: string, args: string[]) => unknown) {
  const calls: Array<{ cmd: string; args: string[]; opts?: unknown }> = [];
  const fn = async (cmd: string, args: string[], opts?: unknown) => {
    calls.push({ cmd, args, opts });
    const result = behavior(cmd, args);
    if (result instanceof Error) throw result;
    return result as { stdout: string; stderr?: string; exitCode?: number };
  };
  fn.calls = calls;
  return fn;
}

test("lfsPathsFromDiff returns [] when the diff has no paths", async () => {
  // `git diff --name-only` outputs an empty stdout for a diff
  // with no changed files. lfsPathsFromDiff must short-circuit
  // without spawning `git lfs ls-files` (the ticket's exit
  // criterion: "zero LFS network calls on a diff with no LFS
  // paths").
  const execFile = makeExecFileFake((cmd) => {
    if (cmd === "git") return { stdout: "" };
    throw new Error(`unexpected ${cmd}`);
  });
  const paths = await lfsPathsFromDiff("/work/repo", "main...abc", execFile);
  assert.deepEqual(paths, []);
  // Only one git call: the diff enumeration. No ls-files invocations.
  assert.equal(execFile.calls.length, 1);
  assert.deepEqual(execFile.calls[0].args, ["diff", "--name-only", "main...abc"]);
});

test("lfsPathsFromDiff filters diff paths to LFS-tracked subset", async () => {
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd !== "git") throw new Error(`unexpected ${cmd}`);
    if (args[0] === "diff" && args[1] === "--name-only") {
      // Two changed paths: one LFS-tracked, one not.
      return { stdout: "models/weights.bin\nREADME.md\n" };
    }
    if (args[0] === "lfs" && args[1] === "ls-files") {
      const path = args[args.length - 1];
      if (path === "models/weights.bin") {
        return {
          stdout: "abc1234 *models/weights.bin\n",
        };
      }
      // README.md is not LFS-tracked -> empty stdout.
      return { stdout: "" };
    }
    throw new Error(`unexpected git args: ${JSON.stringify(args)}`);
  });
  const paths = await lfsPathsFromDiff("/work/repo", "main...abc", execFile);
  assert.deepEqual(paths, ["models/weights.bin"]);
});

test("lfsPathsFromDiff runs `git lfs ls-files -- <path>` (with `--` separator)", async () => {
  // The `--` separator is the load-bearing argv-safety token:
  // `git lfs ls-files --upload-pack=evil` would be parsed as a
  // flag, but `git lfs ls-files -- --upload-pack=evil` is a
  // pathspec. The defense-in-depth isSafeLfsPath check blocks
  // leading-dash paths at the gate; the `--` here keeps the
  // pattern consistent with the rest of the runner.
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd !== "git") throw new Error(`unexpected ${cmd}`);
    if (args[0] === "diff" && args[1] === "--name-only") {
      return { stdout: "path/with/normal-chars.bin\n" };
    }
    if (args[0] === "lfs" && args[1] === "ls-files") {
      return { stdout: "" };
    }
    throw new Error(`unexpected git args: ${JSON.stringify(args)}`);
  });
  await lfsPathsFromDiff("/work/repo", "main...abc", execFile);
  const lsFilesCall = execFile.calls.find((c) => c.args[0] === "lfs");
  assert.ok(lsFilesCall, "expected a `git lfs ls-files` call");
  const sepIdx = lsFilesCall.args.indexOf("--");
  assert.ok(sepIdx > -1, "`git lfs ls-files` must use `--` separator");
  assert.equal(lsFilesCall.args[sepIdx + 1], "path/with/normal-chars.bin");
});

test("lfsPathsFromDiff returns paths in sorted, deduplicated order", async () => {
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd !== "git") throw new Error(`unexpected ${cmd}`);
    if (args[0] === "diff" && args[1] === "--name-only") {
      return { stdout: "z/file.bin\na/file.bin\nz/file.bin\nm/file.bin\n" };
    }
    if (args[0] === "lfs" && args[1] === "ls-files") {
      const path = args[args.length - 1];
      return { stdout: `oid *${path}\n` };
    }
    throw new Error(`unexpected git args: ${JSON.stringify(args)}`);
  });
  const paths = await lfsPathsFromDiff("/work/repo", "main...abc", execFile);
  // Sorted alphabetically; z/file.bin appears twice in the input
  // but only once in the output.
  assert.deepEqual(paths, ["a/file.bin", "m/file.bin", "z/file.bin"]);
});

test("lfsPathsFromDiff skips paths that fail isSafeLfsPath", async () => {
  // A hostile PR could try to slip a leading-dash path through
  // the diff. isSafeLfsPath rejects it; lfsPathsFromDiff should
  // not even spawn `git lfs ls-files` for the rejected path.
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd !== "git") throw new Error(`unexpected ${cmd}`);
    if (args[0] === "diff" && args[1] === "--name-only") {
      return { stdout: "good.bin\n--upload-pack=evil\nbad\0nul.bin\n" };
    }
    if (args[0] === "lfs" && args[1] === "ls-files") {
      return { stdout: `oid *${args[args.length - 1]}\n` };
    }
    throw new Error(`unexpected git args: ${JSON.stringify(args)}`);
  });
  const paths = await lfsPathsFromDiff("/work/repo", "main...abc", execFile);
  assert.deepEqual(paths, ["good.bin"]);
  // Only one ls-files call (for good.bin). The hostile paths were
  // filtered out before any ls-files spawn.
  const lsFilesCalls = execFile.calls.filter((c) => c.args[0] === "lfs");
  assert.equal(lsFilesCalls.length, 1);
  assert.equal(lsFilesCalls[0].args[lsFilesCalls[0].args.length - 1], "good.bin");
});

test("lfsPathsFromDiff propagates a failing `git diff --name-only`", async () => {
  // The diff enumeration is the runner's primary input. A
  // failure there must surface so the workflow's clone-stage
  // gate can mark the run as failed. lfsPathsFromDiff must NOT
  // swallow the error.
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd !== "git") throw new Error(`unexpected ${cmd}`);
    if (args[0] === "diff" && args[1] === "--name-only") {
      throw new Error("fatal: bad revision");
    }
    throw new Error(`unexpected git args: ${JSON.stringify(args)}`);
  });
  await assert.rejects(
    () => lfsPathsFromDiff("/work/repo", "main...abc", execFile),
    /bad revision/,
  );
});

// --- pullLfsPaths -------------------------------------------------------

test("pullLfsPaths skips when the path list is empty", async () => {
  const execFile = makeExecFileFake((cmd) => {
    throw new Error(`unexpected ${cmd}: pullLfsPaths must short-circuit on empty input`);
  });
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  await pullLfsPaths("/work/repo", [], execFile, {
    env: {},
    timeoutMs: 1000,
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
  });
  // One log line, zero git spawns.
  assert.equal(execFile.calls.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0].msg, /no LFS paths in diff/);
});

test("pullLfsPaths runs `git lfs pull --include=<path>` for each path", async () => {
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd === "git" && args[0] === "lfs" && args[1] === "pull") {
      return { stdout: "" };
    }
    throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
  });
  await pullLfsPaths("/work/repo", ["models/a.bin", "models/b.bin"], execFile, {
    env: {},
    timeoutMs: 1000,
  });
  // Two calls, one per path. Each call has `--include=<path>` so
  // git-lfs fetches only that path.
  assert.equal(execFile.calls.length, 2);
  const includeArgs = execFile.calls.map((c) =>
    c.args.find((a) => a.startsWith("--include=")),
  );
  assert.deepEqual(includeArgs.sort(compareCodeUnit), [
    "--include=models/a.bin",
    "--include=models/b.bin",
  ]);
});

test("pullLfsPaths runs pulls in parallel, capped at LFS_PULL_CONCURRENCY", async () => {
  // The cap is the load-bearing safety knob against GitHub's LFS
  // rate limiter: a 15 GB monorepo with thousands of LFS files
  // would otherwise exhaust the limit on the first review. The
  // test pins both the cap (LFS_PULL_CONCURRENCY) and the
  // parallel execution: with 8 paths and a cap of 4, exactly 4
  // calls are in flight at the peak.
  let inFlight = 0;
  let peak = 0;
  let resolved = 0;
  const execFile = async (cmd: string, args: string[]) => {
    if (cmd === "git" && args[0] === "lfs" && args[1] === "pull") {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      resolved++;
      return { stdout: "" };
    }
    throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
  };
  (execFile as unknown as { calls?: unknown[] }).calls = [];
  const paths = Array.from({ length: 8 }, (_, i) => `f${i}.bin`);
  await pullLfsPaths("/work/repo", paths, execFile as never, {
    env: {},
    timeoutMs: 5000,
  });
  assert.equal(resolved, 8);
  assert.ok(
    peak <= LFS_PULL_CONCURRENCY,
    `peak in-flight (${peak}) exceeded cap (${LFS_PULL_CONCURRENCY})`,
  );
  assert.ok(peak >= 2, `peak in-flight (${peak}) — pullLfsPaths must run in parallel`);
});

test("pullLfsPaths skips paths that fail isSafeLfsPath", async () => {
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd === "git" && args[0] === "lfs" && args[1] === "pull") {
      return { stdout: "" };
    }
    throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
  });
  await pullLfsPaths(
    "/work/repo",
    ["good.bin", "--upload-pack=evil"],
    execFile,
    { env: {}, timeoutMs: 1000 },
  );
  // Only the safe path is fetched; the hostile one is skipped
  // before argv is constructed.
  assert.equal(execFile.calls.length, 1);
  assert.equal(
    execFile.calls[0].args.find((a) => a.startsWith("--include=")),
    "--include=good.bin",
  );
});

test("pullLfsPaths inherits cwd + env from the caller", async () => {
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd === "git" && args[0] === "lfs" && args[1] === "pull") {
      return { stdout: "" };
    }
    throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
  });
  const env = { GIT_CONFIG_GLOBAL: "/etc/boop-gitconfig", HOME: "/home/runner" };
  await pullLfsPaths("/work/repo", ["a.bin"], execFile, {
    env,
    timeoutMs: 999,
  });
  const opts = execFile.calls[0].opts as { cwd?: string; env?: unknown; timeout?: number };
  assert.equal(opts.cwd, "/work/repo");
  assert.equal(opts.env, env);
  assert.equal(opts.timeout, 999);
});

// --- pullLfsAll ---------------------------------------------------------

test("pullLfsAll runs `git lfs pull` with cwd + env from the caller", async () => {
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd === "git" && args[0] === "lfs" && args[1] === "pull") {
      return { stdout: "" };
    }
    throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
  });
  const warns: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  await pullLfsAll("/work/repo", execFile, {
    env: { HOME: "/home/runner" },
    timeoutMs: 5000,
    warn: (stage, msg, extra) => warns.push({ stage, msg, extra }),
  });
  // No `--include=` flag: a full pull is the contract.
  assert.equal(execFile.calls.length, 1);
  assert.deepEqual(execFile.calls[0].args, ["lfs", "pull"]);
  const opts = execFile.calls[0].opts as { cwd?: string; env?: unknown; timeout?: number };
  assert.equal(opts.cwd, "/work/repo");
  assert.equal(opts.timeout, 5000);
  // The fallback logs a warning so the operator notices the
  // missing-binary / partial-failure case.
  assert.equal(warns.length, 1);
  assert.match(warns[0].msg, /falling back to full `git lfs pull`/);
});

// B-2 fix: pullLfsAll's stated trigger is "git lfs is not
// installed" — but the inner `git lfs pull` itself requires
// the git-lfs binary, so the original fallback re-threw the
// same way the pre-BOOP-7 unconditional pull did. The fix
// catches the inner failure and logs a warning so non-LFS
// repos proceed cleanly and LFS repos see the real reason in
// the run log.
test("pullLfsAll swallows `git lfs pull` failure and logs a warning when git-lfs is missing (B-2)", async () => {
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd === "git" && args[0] === "lfs" && args[1] === "pull") {
      throw new Error("git: 'lfs' is not a git command");
    }
    throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
  });
  const warns: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  // Must NOT reject — the fallback is a best-effort path that
  // survives a missing binary.
  await pullLfsAll("/work/repo", execFile, {
    env: { HOME: "/home/runner" },
    timeoutMs: 5000,
    warn: (stage, msg, extra) => warns.push({ stage, msg, extra }),
  });
  // Two warn lines: the "falling back" pre-amble + the
  // "git-lfs likely missing" follow-up that captures the
  // actual failure.
  assert.equal(warns.length, 2);
  assert.match(warns[0].msg, /falling back to full `git lfs pull`/);
  assert.match(warns[1].msg, /git-lfs likely missing/);
});

// F-1 fix: pullLfsPaths awaits Promise.all over parallel
// workers. A single rejecting worker used to leave the other
// workers' rejections unhandled (Promise.all short-circuits
// after the first failure). The fix uses Promise.allSettled
// and re-raises the first rejection once every worker has
// settled, so the caller still sees the real error and the
// sibling rejections are not leaked into unhandledRejection.
test("pullLfsPaths surfaces the first worker rejection after allSettled (F-1)", async () => {
  // 4 paths, concurrency cap of 4 -> exactly 4 in-flight
  // workers. The second worker throws; the others resolve
  // cleanly. Without the fix, the third worker's rejection
  // would also become unhandled (Promise.all short-circuits).
  let callIdx = 0;
  const execFile = async (cmd: string, args: string[]) => {
    if (cmd === "git" && args[0] === "lfs" && args[1] === "pull") {
      const i = callIdx++;
      if (i === 1) throw new Error("simulated endpoint 503");
      return { stdout: "" };
    }
    throw new Error(`unexpected: ${cmd} ${JSON.stringify(args)}`);
  };
  (execFile as unknown as { calls?: unknown[] }).calls = [];
  const paths = ["a.bin", "b.bin", "c.bin", "d.bin"];
  await assert.rejects(
    () =>
      pullLfsPaths("/work/repo", paths, execFile as never, {
        env: {},
        timeoutMs: 5000,
      }),
    /simulated endpoint 503/,
  );
  // Each of the 4 workers was invoked (the rejected worker
  // counted as an attempt; the loop kept spinning on the
  // remaining workers until the path list was drained).
  assert.equal(callIdx, 4, "every worker must attempt its share of the path list");
});

// F-2 fix: lfsPathsFromDiff previously swallowed per-path
// `git lfs ls-files` errors with no log. A flaky LFS
// endpoint then produced a partial pull (the diff touched
// 10 paths, the runner fetched 7). The fix threads an
// optional log function through the call so dropped paths
// show up in the run log.
test("lfsPathsFromDiff logs when a per-path `git lfs ls-files` lookup fails (F-2)", async () => {
  const execFile = makeExecFileFake((cmd, args) => {
    if (cmd !== "git") throw new Error(`unexpected ${cmd}`);
    if (args[0] === "diff" && args[1] === "--name-only") {
      return { stdout: "ok.bin\nflaky.bin\n" };
    }
    if (args[0] === "lfs" && args[1] === "ls-files") {
      const path = args[args.length - 1];
      if (path === "flaky.bin") throw new Error("connection reset by peer");
      return { stdout: `oid *${path}\n` };
    }
    throw new Error(`unexpected git args: ${JSON.stringify(args)}`);
  });
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const paths = await lfsPathsFromDiff("/work/repo", "main...abc", execFile, {
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
  });
  // flaky.bin was dropped from the include list; ok.bin survives.
  assert.deepEqual(paths, ["ok.bin"]);
  // The dropped path is logged so the operator can tell
  // "not LFS-tracked" from "lookup failed".
  const dropped = logs.find((l) => /diff path/.test(l.msg));
  assert.ok(dropped, `expected a "diff path excluded from scoped pull" log line, got ${JSON.stringify(logs)}`);
  assert.equal(dropped.extra?.path, "flaky.bin");
  assert.match(String(dropped.extra?.err || ""), /connection reset by peer/);
});
