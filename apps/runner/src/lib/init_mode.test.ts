import { test } from "node:test";
import assert from "node:assert/strict";

import { runInitMode, type InitModeOpts } from "./init_mode.ts";
import type { ExecFileLike, FsLike } from "../types.ts";

// --- BOOP-14: init-mode helpers -----------------------------------------

function makeMockFs() {
  const calls: Array<[string, unknown[]]> = [];
  return {
    calls,
    rm: async (...args: unknown[]) => { calls.push(["rm", args]); },
    mkdir: async (...args: unknown[]) => { calls.push(["mkdir", args]); },
    writeFile: async (...args: unknown[]) => { calls.push(["writeFile", args]); },
    unlink: async (...args: unknown[]) => { calls.push(["unlink", args]); },
  };
}

interface ExecCall {
  bin: string;
  args: string[];
  opts?: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv };
}

function makeMockExecFile(stdoutByIndex: string[] = []) {
  const calls: ExecCall[] = [];
  let idx = 0;
  const fn = ((bin: string, args: string[], opts?: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv }) => {
    calls.push({ bin, args, opts });
    const stdout = idx < stdoutByIndex.length ? stdoutByIndex[idx] : "";
    idx++;
    return Promise.resolve({ stdout, stderr: "" });
  }) as ExecFileLike & { calls: ExecCall[] };
  fn.calls = calls;
  return fn;
}

function makeInitOpts(overrides: Partial<InitModeOpts> = {}): InitModeOpts & { execFile: ReturnType<typeof makeMockExecFile>; fs: ReturnType<typeof makeMockFs> } {
  const fs = overrides.fs ?? (makeMockFs() as unknown as FsLike);
  const execFile = overrides.execFile ?? makeMockExecFile();
  return {
    ctx: {
      prOwner: "qubitquilt",
      prRepo: "boop",
      prBaseRef: "main",
      prHeadSha: "",
      home: "/home/runner",
      tenantId: "acme",
      ...overrides.ctx,
    },
    fs,
    execFile,
    paths: {
      repoDir: "/work/repo",
      netrc: "/tmp/boop-netrc",
      gitconfig: "/tmp/boop-gitconfig",
    },
    installationToken: "ghs_testtoken",
    dashboardUrl: "http://boop-receiver.dev-tools.svc.cluster.local:8080",
    dashboardToken: "tenant-init-job-token",
    tenantId: "acme",
    jobName: "boop-init-acme-qubitquilt-boop",
    log: () => {},
    errlog: () => {},
    ...overrides,
  };
}

const SHA = "0123456789abcdef0123456789abcdef01234567";

// standardStdout returns the stdout array for a successful
// runInitMode, keyed by execFile call index:
//
//   0 git clone              4 git lfs fetch --all
//   1 git lfs install        5 git lfs checkout
//   2 git fetch              6 codegraph init -y
//   3 git checkout           7 codegraph status --json
//                            8 git rev-parse HEAD  -> SHA
//
// BOOP-107 added indices 6 and 7. Index 7 returns a real status
// payload so the happy path logs a built index; the tests that
// care about the no-graph path override this.
function standardStdout(): string[] {
  return [
    "",
    "",
    "",
    "",
    "",
    "",
    "indexed",
    JSON.stringify({
      initialized: true,
      fileCount: 495,
      nodeCount: 8497,
      edgeCount: 22869,
      dbSizeBytes: 33067008,
      walSizeBytes: 0,
    }),
    SHA + "\n",
  ];
}

test("runInitMode throws when tenantId is empty", async () => {
  const opts = makeInitOpts({ tenantId: "" });
  await assert.rejects(
    () => runInitMode(opts),
    /BOOP_TENANT_ID is required/,
  );
});

test("runInitMode throws when dashboardUrl is unset", async () => {
  const opts = makeInitOpts({ dashboardUrl: "" });
  opts.execFile = makeMockExecFile(standardStdout());
  await assert.rejects(
    () => runInitMode(opts),
    /BOOP_DASHBOARD_URL and BOOP_DASHBOARD_TOKEN/,
  );
});

test("runInitMode writes credential + gitconfig before any git calls", async () => {
  const opts = makeInitOpts();
  opts.execFile = makeMockExecFile(standardStdout());
  const exec = opts.execFile as ReturnType<typeof makeMockExecFile> & { calls: ExecCall[] };

  let fetchCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls++;
    return new Response(null, { status: 204 });
  };
  try {
    await runInitMode(opts);
  } finally {
    globalThis.fetch = realFetch;
  }

  const fs = opts.fs as ReturnType<typeof makeMockFs>;
  const fsCalls = fs.calls.map((c) => c[0]);
  // First fs calls: rm repoDir, mkdir repoDir, writeFile
  // credential, writeFile gitconfig.
  assert.equal(fsCalls[0], "rm");
  assert.equal(fsCalls[1], "mkdir");
  assert.equal(fsCalls[2], "writeFile");
  assert.equal(fsCalls[3], "writeFile");
  assert.deepEqual(fs.calls.filter((c) => c[0] === "unlink").map((c) => c[1][0]).sort(),
    [opts.paths.gitconfig, opts.paths.netrc].sort());

  // 9 execFile calls: clone, lfs install, fetch, checkout,
  // lfs fetch, lfs checkout, codegraph init, codegraph status,
  // rev-parse.
  assert.equal(exec.calls.length, 9);
  const op = (i: number) => exec.calls[i].args;
  assert.ok(op(0).includes("clone"));
  assert.ok(op(0).includes("--no-checkout"));
  assert.ok(op(1).includes("lfs"));
  assert.ok(op(1).includes("install"));
  assert.ok(op(1).includes("--local"));
  assert.ok(op(2).includes("fetch"));
  assert.ok(op(3).includes("checkout"));
  assert.ok(op(4).includes("lfs"));
  assert.ok(op(4).includes("fetch"));
  assert.ok(op(5).includes("lfs"));
  assert.ok(op(5).includes("checkout"));
  assert.ok(op(6).includes("init"));
  assert.ok(op(7).includes("status"));
  assert.ok(op(8).includes("rev-parse"));

  // The complete POST lands last.
  assert.equal(fetchCalls, 1);
});

test("runInitMode cleans a credential after gitconfig creation fails", async () => {
  const opts = makeInitOpts();
  const fs = opts.fs as ReturnType<typeof makeMockFs>;
  fs.writeFile = async (...args: unknown[]) => {
    fs.calls.push(["writeFile", args]);
    if (args[0] === opts.paths.gitconfig) throw new Error("write failed");
  };
  await assert.rejects(runInitMode(opts), /write failed/);
  assert.deepEqual(fs.calls.filter((c) => c[0] === "unlink").map((c) => c[1][0]), [opts.paths.netrc]);
});

test("runInitMode uses cwd locked to repoDir for the cwd-bound git calls", async () => {
  const opts = makeInitOpts();
  opts.execFile = makeMockExecFile(standardStdout());
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 204 });
  try {
    await runInitMode(opts);
  } finally {
    globalThis.fetch = realFetch;
  }
  const exec = opts.execFile as ReturnType<typeof makeMockExecFile> & { calls: ExecCall[] };
  // lfs install (1), fetch (2), checkout (3), lfs fetch (4),
  // lfs checkout (5), rev-parse (8) all run with
  // cwd = repoDir.
  for (const i of [1, 2, 3, 4, 5, 8]) {
    assert.equal(exec.calls[i].opts?.cwd, "/work/repo", `call ${i} cwd`);
  }
  // The codegraph calls (6, 7) deliberately do NOT set cwd: the
  // project directory travels in argv (as a trailing positional
  // for `init`, via `-p` for `status`), so a call cannot be
  // misdirected by whatever cwd a future caller leaves behind.
  for (const i of [6, 7]) {
    assert.equal(exec.calls[i].bin, "codegraph", `call ${i} binary`);
    assert.ok(
      exec.calls[i].args.includes("/work/repo"),
      `call ${i} must name the project in argv`,
    );
    assert.equal(exec.calls[i].opts?.cwd, undefined, `call ${i} must not rely on cwd`);
  }
});

test("runInitMode falls back to no-LFS when git lfs install fails", async () => {
  const opts = makeInitOpts();
  // Custom mock: lfs install rejects, but the rest succeed.
  // The SHA is at index 5 (rev-parse becomes index 5 because
  // lfs fetch + lfs checkout never run when the install
  // failed).
  const calls: ExecCall[] = [];
  const execFile = ((bin: string, args: string[], opts2?: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv }) => {
    calls.push({ bin, args, opts: opts2 });
    if (args[0] === "lfs" && args[1] === "install") {
      return Promise.reject(new Error("git: 'lfs' is not a git command"));
    }
    if (args[0] === "rev-parse") {
      return Promise.resolve({ stdout: SHA + "\n", stderr: "" });
    }
    return Promise.resolve({ stdout: "", stderr: "" });
  }) as ExecFileLike & { calls: ExecCall[] };
  execFile.calls = calls;
  opts.execFile = execFile;

  const logs: Array<{ stage: string; msg: string }> = [];
  opts.log = (stage: string, msg: string) => { logs.push({ stage, msg }); };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 204 });
  try {
    await runInitMode(opts);
  } finally {
    globalThis.fetch = realFetch;
  }
  // The fallback log line is the load-bearing signal.
  const fallback = logs.find((l) => /git lfs install --local failed/.test(l.msg));
  assert.ok(fallback, "expected fallback log line; got: " + JSON.stringify(logs));
});

test("runInitMode still completes when the codegraph index fails", async () => {
  // BOOP-107's load-bearing property. A repo with no graph
  // reviews fine, so a graph failure must never be the reason a
  // tenant cannot be onboarded: the failure is logged and the
  // complete POST still fires.
  const opts = makeInitOpts();
  const calls: ExecCall[] = [];
  const execFile = ((bin: string, args: string[], opts2?: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv }) => {
    calls.push({ bin, args, opts: opts2 });
    if (bin === "codegraph") {
      return Promise.reject(new Error("spawn codegraph ENOENT"));
    }
    if (args[0] === "rev-parse") {
      return Promise.resolve({ stdout: SHA + "\n", stderr: "" });
    }
    return Promise.resolve({ stdout: "", stderr: "" });
  }) as ExecFileLike & { calls: ExecCall[] };
  execFile.calls = calls;
  opts.execFile = execFile;

  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  opts.log = (stage: string, msg: string, extra?: Record<string, unknown>) => {
    logs.push({ stage, msg, extra });
  };
  let posts = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    posts++;
    return new Response(null, { status: 204 });
  };
  try {
    await runInitMode(opts);
  } finally {
    globalThis.fetch = realFetch;
  }

  const failure = logs.find((l) => /codegraph index unavailable/.test(l.msg));
  assert.ok(failure, "expected a codegraph failure log; got: " + JSON.stringify(logs));
  assert.ok(calls.some((c) => c.bin === "codegraph"), "expected the index to be attempted");
  assert.equal(posts, 1, "the complete POST must still fire without a graph");
});

test("runInitMode logs index stats when the graph builds", async () => {
  // The measurement BOOP-106 (WAL valve) and BOOP-111 (PVC
  // budget) are sized against. If it stops being logged, they
  // are guessing again.
  const opts = makeInitOpts();
  opts.execFile = makeMockExecFile(standardStdout());
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  opts.log = (stage: string, msg: string, extra?: Record<string, unknown>) => {
    logs.push({ stage, msg, extra });
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 204 });
  try {
    await runInitMode(opts);
  } finally {
    globalThis.fetch = realFetch;
  }

  const built = logs.find((l) => /codegraph index built/.test(l.msg));
  assert.ok(built, "expected a built log line; got: " + JSON.stringify(logs));
  assert.equal(built.extra?.files, 495);
  assert.equal(built.extra?.symbols, 8497);
  assert.equal(built.extra?.db_bytes, 33067008);
  assert.equal(typeof built.extra?.elapsed_ms, "number");
});

test("runInitMode POSTs the receiver's internal complete route with the per-Job token", async () => {
  const opts = makeInitOpts();
  opts.execFile = makeMockExecFile(standardStdout());

  let capturedUrl = "";
  let capturedMethod = "";
  let capturedHeaders: Record<string, string> = {};
  let capturedBody = "";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedMethod = init?.method ?? "";
    capturedHeaders = Object.fromEntries(
      Object.entries(init?.headers ?? {}).map(([k, v]) => [k, String(v)]),
    );
    capturedBody = String(init?.body ?? "");
    return new Response(null, { status: 204 });
  };
  try {
    await runInitMode(opts);
  } finally {
    globalThis.fetch = realFetch;
  }
  // URL: /api/internal/onboarding/{tenant}/{owner}/{name}/complete.
  assert.match(capturedUrl, /\/api\/internal\/onboarding\/acme\/qubitquilt\/boop\/complete$/);
  assert.equal(capturedMethod, "POST");
  assert.equal(capturedHeaders["X-BOOP-Runner-Token"], "tenant-init-job-token");
  assert.equal(capturedHeaders["Content-Type"], "application/json");
  const body = JSON.parse(capturedBody);
  assert.equal(body.head_sha, SHA);
});

test("runInitMode throws when receiver returns non-2xx", async () => {
  const opts = makeInitOpts();
  opts.execFile = makeMockExecFile(standardStdout());
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("nope", { status: 500 });
  try {
    await assert.rejects(
      () => runInitMode(opts),
      /complete POST returned 500/,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});
