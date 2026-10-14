// Tests for BOOP-202: setup manifest reader.
//
// `setup.ts` is the security-sensitive boundary between the
// `.boop/setup.yaml` file (PR-controlled) and the runner's
// clone-time pipeline. The manifest decides which shell commands
// run with the runner's network egress + secret mounts, so every
// parser branch, cache hit/miss path, and denylist predicate is
// pinned here.
//
// Coverage:
//   - loadSetupManifest: ENOENT -> EMPTY_MANIFEST, parse failure
//     -> EMPTY_MANIFEST + errlog, version mismatch -> EMPTY_MANIFEST,
//     valid manifest -> parsed shape, env coercion, step shape.
//   - runSetup: cache hit short-circuits the execFile call;
//     cache miss runs the step with cwd locked to repoDir and the
//     manifest's env merged; non-zero exit -> throws; writes
//     the .done marker; cache key shifts when a key file's
//     mtime/size changes.
//   - availableTestsMessage: empty manifest -> empty string;
//     populated manifest -> fenced block with each test's name +
//     command.
//   - isSetupManifestPath: matches `.boop/setup.yaml`, rejects
//     siblings + nested variants + path-traversal escapes.
//
// The read_file denylist integration with tools.ts lives in
// tools.test.ts ("read_file rejects the setup manifest" +
// "read_file still allows other paths under .boop/").

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import {
  loadSetupManifest,
  runSetup,
  availableTestsMessage,
  isSetupManifestPath,
  setupStepRetryBackoffMs,
  SETUP_STEP_DEFAULT_TIMEOUT_MS,
  SETUP_STEP_RETRY_ATTEMPTS,
  SETUP_STEP_RETRY_BACKOFF_MIN_MS,
  SETUP_STEP_RETRY_BACKOFF_MAX_MS,
  EMPTY_MANIFEST,
  type SetupManifest,
  type SetupStep,
  type RunSetupDeps,
} from "./setup.ts";

// --- loadSetupManifest --------------------------------------------------

function makeFsFake(files: Record<string, string>) {
  return {
    readFile: async (p: string, _enc?: string) => {
      if (!(p in files)) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return files[p];
    },
  };
}

const REPO = "/work/repo";

test("loadSetupManifest returns EMPTY_MANIFEST when the file is absent (ENOENT)", async () => {
  // The ENOENT case is the deliberate boot state — operators may
  // not have staged `.boop/setup.yaml`. The runner treats the
  // empty manifest as "no setup steps, no tests, no env".
  const fs = makeFsFake({});
  const manifest = await loadSetupManifest(REPO, fs);
  assert.deepEqual(manifest, EMPTY_MANIFEST);
});

// F-3 fix: a non-ENOENT read failure (EACCES, EIO, EISDIR, ...)
// is a real operator-visible failure, not the deliberate
// "no manifest" boot state. The pre-fix code returned
// EMPTY_MANIFEST for every read error, masking the difference
// between "config does not exist" and "config unreadable".
test("loadSetupManifest re-throws non-ENOENT read errors (F-3)", async () => {
  // EACCES is the realistic case (the manifest exists but is
  // not readable by the runner's UID). The pre-fix code
  // swallowed it; the fix re-throws after logging so the
  // fetchStage gate can mark the run as failed.
  const errs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const fs = {
    readFile: async () => {
      throw Object.assign(new Error(`EACCES: permission denied`), {
        code: "EACCES",
      });
    },
  };
  await assert.rejects(
    () =>
      loadSetupManifest(
        REPO,
        fs,
        (stage, msg, extra) => errs.push({ stage, msg, extra }),
      ),
    /EACCES/,
  );
  // The error is logged so an operator chasing "why did the
  // manifest not load?" sees the EACCES code in the run log.
  assert.ok(
    errs.some((e) => e.msg === "manifest read failed (not ENOENT)"),
    `expected a "manifest read failed (not ENOENT)" log line, got ${JSON.stringify(errs)}`,
  );
  assert.equal(
    errs.find((e) => e.msg === "manifest read failed (not ENOENT)")?.extra?.code,
    "EACCES",
  );
});

test("loadSetupManifest returns EMPTY_MANIFEST when the file fails to parse", async () => {
  // A typo in the manifest must not block reviews. The runner
  // logs the failure and falls through to "no setup".
  const errs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const fs = makeFsFake({
    [`${REPO}/.boop/setup.yaml`]: "version: 1\nsetup:\n  - name: install\n    run",
  });
  const manifest = await loadSetupManifest(
    REPO,
    fs,
    (stage, msg, extra) => errs.push({ stage, msg, extra }),
  );
  assert.deepEqual(manifest, EMPTY_MANIFEST);
  assert.ok(errs.length > 0, "expected at least one errlog entry");
  assert.equal(errs[0].stage, "setup");
  assert.match(errs[0].msg, /parse failed/);
});

test("loadSetupManifest returns EMPTY_MANIFEST when version is not 1", async () => {
  // Future versions land behind a new feature flag; mismatched
  // versions fall through to the empty manifest rather than
  // silently running the wrong shape.
  const errs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const fs = makeFsFake({
    [`${REPO}/.boop/setup.yaml`]: "version: 2\nsetup: []\n",
  });
  const manifest = await loadSetupManifest(
    REPO,
    fs,
    (stage, msg, extra) => errs.push({ stage, msg, extra }),
  );
  assert.deepEqual(manifest, EMPTY_MANIFEST);
  assert.equal(errs[0].msg, "manifest version mismatch");
});

test("loadSetupManifest parses a valid manifest", async () => {
  const yaml = [
    "version: 1",
    "env:",
    "  NODE_ENV: production",
    "setup:",
    "  - name: install",
    "    run: pnpm install --frozen-lockfile",
    "    cache_key_files:",
    "      - pnpm-lock.yaml",
    "    timeout: 300000",
    "test:",
    "  - name: unit",
    "    run: pnpm test",
    "    cache_key_files:",
    "      - pnpm-lock.yaml",
    "",
  ].join("\n");
  const fs = makeFsFake({ [`${REPO}/.boop/setup.yaml`]: yaml });
  const manifest = await loadSetupManifest(REPO, fs);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.env.NODE_ENV, "production");
  assert.equal(manifest.setup.length, 1);
  assert.equal(manifest.setup[0].name, "install");
  assert.equal(manifest.setup[0].run, "pnpm install --frozen-lockfile");
  assert.deepEqual(manifest.setup[0].cache_key_files, ["pnpm-lock.yaml"]);
  assert.equal(manifest.setup[0].timeout, 300000);
  assert.equal(manifest.test.length, 1);
  assert.equal(manifest.test[0].name, "unit");
});

test("loadSetupManifest coerces numeric/boolean env values to strings", async () => {
  // YAML scalars in the env block land as native types when the
  // parser sees `0` / `true`. The runner exports them as strings
  // so the spawned shell sees a stable shape.
  const yaml = [
    "version: 1",
    "env:",
    "  PORT: 3000",
    "  DEBUG: false",
    "setup: []",
    "test: []",
    "",
  ].join("\n");
  const fs = makeFsFake({ [`${REPO}/.boop/setup.yaml`]: yaml });
  const manifest = await loadSetupManifest(REPO, fs);
  assert.equal(manifest.env.PORT, "3000");
  assert.equal(manifest.env.DEBUG, "false");
});

test("loadSetupManifest skips steps missing name or run", async () => {
  // The runner cannot run a step without a command. Skipped
  // entries don't block the rest of the manifest.
  const errs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const yaml = [
    "version: 1",
    "setup:",
    "  - run: pnpm install",
    "  - name: bad",
    "  - name: ok",
    "    run: pnpm test",
    "test: []",
    "",
  ].join("\n");
  const fs = makeFsFake({ [`${REPO}/.boop/setup.yaml`]: yaml });
  const manifest = await loadSetupManifest(
    REPO,
    fs,
    (stage, msg, extra) => errs.push({ stage, msg, extra }),
  );
  assert.equal(manifest.setup.length, 1);
  assert.equal(manifest.setup[0].name, "ok");
  assert.ok(errs.length >= 2);
});

// --- runSetup -----------------------------------------------------------

function fakeCreateHash() {
  const updates: string[] = [];
  let hash = 0;
  return {
    updates,
    fn: (alg: string) => {
      assert.equal(alg, "sha256");
      return {
        update(s: string) {
          updates.push(s);
          for (let i = 0; i < s.length; i++) {
            hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
          }
          return this;
        },
        digest(enc: string) {
          assert.equal(enc, "hex");
          return hash.toString(16).padStart(8, "0").slice(0, 16);
        },
      };
    },
  };
}

function makeRunSetupDeps(opts: {
  fs?: Record<string, string>;
  execCalls?: Array<{ cmd: string; args: string[]; opts?: unknown }>;
  execResult?: { exitCode?: number; stderr?: string; stdout?: string };
  execThrows?: Error;
  stats?: Record<string, { mtimeMs: number; size: number }>;
  manifest?: SetupManifest;
  log?: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }>;
}) {
  const execCalls = opts.execCalls ?? [];
  const fs = {
    readFile: async (p: string, _enc?: string) => {
      if (!opts.fs || !(p in opts.fs)) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return opts.fs[p];
    },
    writeFile: async () => {},
    mkdir: async () => {},
    rm: async () => {},
    unlink: async () => {},
    stat: async (p: string) => {
      if (!opts.stats || !(p in opts.stats)) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return opts.stats[p];
    },
  };
  const execFile = async (cmd: string, args: string[], execOpts?: unknown) => {
    execCalls.push({ cmd, args, opts: execOpts });
    if (opts.execThrows) throw opts.execThrows;
    return {
      stdout: opts.execResult?.stdout ?? "",
      stderr: opts.execResult?.stderr ?? "",
      exitCode: opts.execResult?.exitCode ?? 0,
    };
  };
  const logs = opts.log ?? [];
  const logFn = (stage: string, msg: string, extra?: Record<string, unknown>) => {
    logs.push({ stage, msg, extra });
  };
  return {
    deps: {
      fs,
      execFile,
      stat: fs.stat as unknown as RunSetupDeps["stat"],
      repoDir: REPO,
      log: logFn,
      errlog: logFn,
      createHash: fakeCreateHash().fn,
    } satisfies RunSetupDeps,
    execCalls,
    logs,
  };
}

test("runSetup is a no-op when the manifest has no setup steps", async () => {
  const { deps, execCalls, logs } = makeRunSetupDeps({});
  await runSetup(EMPTY_MANIFEST, deps);
  assert.equal(execCalls.length, 0);
  // No "running setup steps" log line either — the empty
  // manifest's no-op is silent.
  assert.equal(logs.length, 0);
});

test("runSetup runs each step in declaration order", async () => {
  // The runner does not currently honour depends_on ordering —
  // declared order is the contract. A future topological sort
  // ticket would change this; the test pins the current shape.
  const { deps, execCalls } = makeRunSetupDeps({});
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [
      { name: "a", run: "echo a" },
      { name: "b", run: "echo b" },
    ],
    test: [],
  };
  await runSetup(manifest, deps);
  assert.equal(execCalls.length, 2);
  assert.deepEqual(execCalls[0].args, ["-lc", "echo a"]);
  assert.deepEqual(execCalls[1].args, ["-lc", "echo b"]);
});

test("runSetup locks cwd to repoDir and merges the manifest env", async () => {
  const { deps, execCalls } = makeRunSetupDeps({});
  const manifest: SetupManifest = {
    version: 1,
    env: { NODE_ENV: "production", LOG_LEVEL: "debug" },
    setup: [{ name: "install", run: "pnpm install" }],
    test: [],
  };
  await runSetup(manifest, deps);
  const opts = execCalls[0].opts as { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number };
  assert.equal(opts.cwd, REPO);
  assert.equal(opts.env?.NODE_ENV, "production");
  assert.equal(opts.env?.LOG_LEVEL, "debug");
});

test("runSetup applies the default timeout when step omits timeout", async () => {
  const { deps, execCalls } = makeRunSetupDeps({});
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "pnpm install" }],
    test: [],
  };
  await runSetup(manifest, deps);
  const opts = execCalls[0].opts as { timeout?: number };
  assert.equal(opts.timeout, SETUP_STEP_DEFAULT_TIMEOUT_MS);
});

test("runSetup clamps oversized timeout to SETUP_STEP_MAX_TIMEOUT_MS", async () => {
  // A misconfigured manifest could ship `timeout: 999999999` and
  // eat the runner's 25-min Job ceiling. The clamp caps each step
  // at SETUP_STEP_MAX_TIMEOUT_MS so a hostile PR cannot DoS the
  // runner this way.
  const { deps, execCalls } = makeRunSetupDeps({});
  const { SETUP_STEP_MAX_TIMEOUT_MS } = await import("./setup.ts");
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "pnpm install", timeout: 99_999_999 }],
    test: [],
  };
  await runSetup(manifest, deps);
  const opts = execCalls[0].opts as { timeout?: number };
  assert.equal(opts.timeout, SETUP_STEP_MAX_TIMEOUT_MS);
});

test("runSetup throws when a step exits non-zero", async () => {
  const { deps } = makeRunSetupDeps({
    execResult: { exitCode: 2, stderr: "boom" },
  });
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "false" }],
    test: [],
  };
  await assert.rejects(
    () => runSetup(manifest, deps),
    /setup step 'install' exited 2/,
  );
});

test("runSetup throws when the execFile call itself throws", async () => {
  const { deps } = makeRunSetupDeps({
    execThrows: new Error("spawn ENOENT"),
  });
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "missing-binary" }],
    test: [],
  };
  await assert.rejects(() => runSetup(manifest, deps), /spawn ENOENT/);
});

// F-4 fix: runSetup retries transient execFile failures up to
// SETUP_STEP_RETRY_ATTEMPTS times. The realistic shape is
// `pnpm install` against a flaky registry — the spawn layer
// throws (EAI_AGAIN / ECONNRESET), the step hasn't actually
// run, and a single retry catches the transient blip.
//
// The production backoff is 500ms / 1s / 2s (capped at 8s) —
// the test asserts the retry *count*, not the wall time. The
// test injects a custom execFile counter via `deps.fs` so the
// retry count is observable.
test("runSetup retries transient execFile failures up to SETUP_STEP_RETRY_ATTEMPTS (F-4)", async () => {
  let callIdx = 0;
  const execFile: RunSetupDeps["execFile"] = (async (...args: unknown[]) => {
    const i = callIdx++;
    if (i < 2) {
      throw new Error("ECONNRESET");
    }
    return {
      stdout: "",
      stderr: "",
      exitCode: 0,
    };
  }) as RunSetupDeps["execFile"];
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const deps: RunSetupDeps = {
    fs: {
      readFile: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      writeFile: async () => {},
      mkdir: async () => {},
      rm: async () => {},
      unlink: async () => {},
      stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    },
    execFile,
    stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    repoDir: REPO,
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
    errlog: (stage, msg, extra) => logs.push({ stage, msg, extra }),
    // F-4 fix: inject a no-op sleep so the retry path doesn't
    // actually wait 1.5s of exponential backoff in the test.
    sleep: async () => {},
  };
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "pnpm install" }],
    test: [],
  };
  await runSetup(manifest, deps);
  // 3 execFile calls: 2 failures + 1 success.
  assert.equal(callIdx, 3, "expected execFile to be called 3 times (2 retries + 1 success)");
  // The two retries are logged so the operator chasing "why
  // did install take longer than expected?" sees the answer.
  const retries = logs.filter((l) => /step exec threw, retrying/.test(l.msg));
  assert.equal(retries.length, 2);
});

test("runSetup throws after exhausting SETUP_STEP_RETRY_ATTEMPTS (F-4)", async () => {
  let callIdx = 0;
  const execFile: RunSetupDeps["execFile"] = (async () => {
    callIdx++;
    throw new Error("ECONNRESET");
  }) as RunSetupDeps["execFile"];
  const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
  const deps: RunSetupDeps = {
    fs: {
      readFile: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      writeFile: async () => {},
      mkdir: async () => {},
      rm: async () => {},
      unlink: async () => {},
      stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    },
    execFile,
    stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    repoDir: REPO,
    log: (stage, msg, extra) => logs.push({ stage, msg, extra }),
    errlog: (stage, msg, extra) => logs.push({ stage, msg, extra }),
    sleep: async () => {},
  };
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "pnpm install" }],
    test: [],
  };
  await assert.rejects(() => runSetup(manifest, deps), /ECONNRESET/);
  // SETUP_STEP_RETRY_ATTEMPTS invocations; no success.
  assert.equal(callIdx, 3);
  // The final failure is logged with the attempt count so the
  // operator sees the budget was exhausted.
  assert.ok(
    logs.some(
      (l) => /step failed/.test(l.msg) && l.extra?.attempts === 3,
    ),
    `expected a "step failed" log with attempts=3, got ${JSON.stringify(logs)}`,
  );
});

test("runSetup does NOT retry on non-zero exit code (F-4)", async () => {
  // A step that runs and exits non-zero is a real setup
  // failure (e.g. `pnpm install` exits 1 on a malformed
  // package.json). The retry path is reserved for
  // process-layer failures; logical failures abort
  // immediately so the operator sees the real error rather
  // than a transient-retry wash.
  const { deps, execCalls } = makeRunSetupDeps({
    execResult: { exitCode: 1, stderr: "ERR_PNPM_BAD_MANIFEST" },
  });
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "pnpm install" }],
    test: [],
  };
  await assert.rejects(
    () => runSetup(manifest, deps),
    /setup step 'install' exited 1/,
  );
  // Exactly one execFile call — no retry on exit-code errors.
  assert.equal(execCalls.length, 1);
});

// --- BOOP-202: the retry budget + backoff formula are the public
// `.boop/setup.yaml` contract. One test per bound — the attempt
// count, the backoff floor, and the backoff cap — plus one that
// pins the sleeps the live retry loop actually awaits to the
// formula, so the documented numbers and the running code cannot
// drift apart.

test("setup retry contract: the three bounds are fixed (BOOP-202)", () => {
  assert.equal(SETUP_STEP_RETRY_ATTEMPTS, 3);
  assert.equal(SETUP_STEP_RETRY_BACKOFF_MIN_MS, 500);
  assert.equal(SETUP_STEP_RETRY_BACKOFF_MAX_MS, 8_000);
});

test("setupStepRetryBackoffMs floors at MIN and doubles per attempt (BOOP-202)", () => {
  assert.equal(setupStepRetryBackoffMs(1), SETUP_STEP_RETRY_BACKOFF_MIN_MS);
  assert.equal(setupStepRetryBackoffMs(1), 500);
  assert.equal(setupStepRetryBackoffMs(2), 1_000);
  assert.equal(setupStepRetryBackoffMs(3), 2_000);
});

test("setupStepRetryBackoffMs never exceeds MAX (BOOP-202)", () => {
  assert.equal(setupStepRetryBackoffMs(4), 4_000);
  assert.equal(setupStepRetryBackoffMs(5), SETUP_STEP_RETRY_BACKOFF_MAX_MS);
  assert.equal(setupStepRetryBackoffMs(50), SETUP_STEP_RETRY_BACKOFF_MAX_MS);
  // The cap holds for every attempt, not just the sampled ones.
  for (let attempt = 1; attempt <= 100; attempt++) {
    assert.ok(
      setupStepRetryBackoffMs(attempt) <= SETUP_STEP_RETRY_BACKOFF_MAX_MS,
      `attempt ${attempt} exceeded the backoff cap`,
    );
  }
});

test("runSetup awaits the backoff formula between attempts (BOOP-202)", async () => {
  // The sleep resolves on a later macrotask, so an `await` that
  // is dropped (fire-and-forget) would let the next attempt run
  // before the sleep recorded itself — the event order pins the
  // await, not just the values.
  const events: string[] = [];
  let callIdx = 0;
  // Throw twice, succeed on the third attempt: the exact shape the
  // F-4 finding describes (a transient spawn-layer blip).
  const execFile: RunSetupDeps["execFile"] = (async () => {
    events.push("exec");
    const i = callIdx++;
    if (i < 2) throw new Error("ECONNRESET");
    return { stdout: "", stderr: "", exitCode: 0 };
  }) as RunSetupDeps["execFile"];
  const deps: RunSetupDeps = {
    fs: {
      readFile: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      writeFile: async () => {},
      mkdir: async () => {},
      rm: async () => {},
      unlink: async () => {},
      stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    },
    execFile,
    stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    repoDir: REPO,
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          events.push(`sleep:${ms}`);
          resolve();
        }, 0);
      }),
  };
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "pnpm install" }],
    test: [],
  };
  await runSetup(manifest, deps);
  assert.equal(callIdx, SETUP_STEP_RETRY_ATTEMPTS);
  // 3 attempts → 2 inter-attempt sleeps, each awaited before the
  // next exec; the values come from the formula, not a hardcode.
  assert.deepEqual(events, [
    "exec",
    `sleep:${setupStepRetryBackoffMs(1)}`,
    "exec",
    `sleep:${setupStepRetryBackoffMs(2)}`,
    "exec",
  ]);
});

test("runSetup does NOT retry a non-zero exit delivered as an execFile rejection (BOOP-202)", async () => {
  // Production wires `execFile = promisify(execFile)`, which
  // REJECTS on a non-zero exit with a numeric `err.code` — not a
  // resolved `{ exitCode }`. The no-retry contract must hold for
  // that shape too (it did not before BOOP-202's follow-up: the
  // catch retried every rejection, so a step exiting 1 ran 3x).
  let calls = 0;
  const execFile: RunSetupDeps["execFile"] = (async () => {
    calls++;
    throw Object.assign(new Error("Command failed: /bin/sh -lc pnpm install"), {
      code: 1,
      stdout: "",
      stderr: "ERR_PNPM_BAD_MANIFEST",
    });
  }) as RunSetupDeps["execFile"];
  const sleeps: number[] = [];
  const deps: RunSetupDeps = {
    fs: {
      readFile: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      writeFile: async () => {},
      mkdir: async () => {},
      rm: async () => {},
      unlink: async () => {},
      stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    },
    execFile,
    stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    repoDir: REPO,
    sleep: async (ms) => { sleeps.push(ms); },
  };
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "pnpm install" }],
    test: [],
  };
  await assert.rejects(() => runSetup(manifest, deps), /setup step 'install' exited 1/);
  assert.equal(calls, 1, "must not retry a non-zero exit");
  assert.deepEqual(sleeps, [], "no backoff sleep on a real failure");
});

test("runSetup does NOT retry a killed/timeout rejection (BOOP-202)", async () => {
  // A step killed at its timeout (or by SIGTERM) already ran; it
  // is not a spawn-layer blip and must not be retried.
  let calls = 0;
  const execFile: RunSetupDeps["execFile"] = (async () => {
    calls++;
    throw Object.assign(new Error("Command failed: timed out"), {
      killed: true,
      signal: "SIGTERM",
      code: null,
    });
  }) as RunSetupDeps["execFile"];
  const deps: RunSetupDeps = {
    fs: {
      readFile: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      writeFile: async () => {},
      mkdir: async () => {},
      rm: async () => {},
      unlink: async () => {},
      stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    },
    execFile,
    stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    repoDir: REPO,
    sleep: async () => {},
  };
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "pnpm install" }],
    test: [],
  };
  await assert.rejects(() => runSetup(manifest, deps), /timed out/);
  assert.equal(calls, 1, "must not retry a killed child");
});

test("runSetup does NOT retry an execFile maxBuffer overflow (BOOP-202)", async () => {
  // A chatty-but-real step overruns maxBuffer deterministically;
  // retrying it wastes the budget and misreports the cause.
  let calls = 0;
  const execFile: RunSetupDeps["execFile"] = (async () => {
    calls++;
    throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
  }) as RunSetupDeps["execFile"];
  const deps: RunSetupDeps = {
    fs: {
      readFile: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      writeFile: async () => {},
      mkdir: async () => {},
      rm: async () => {},
      unlink: async () => {},
      stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    },
    execFile,
    stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    repoDir: REPO,
    sleep: async () => {},
  };
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [{ name: "install", run: "pnpm install" }],
    test: [],
  };
  await assert.rejects(() => runSetup(manifest, deps), /maxBuffer/);
  assert.equal(calls, 1, "must not retry a maxBuffer overrun");
});

// --- cache invalidation -------------------------------------------------

// Compute the cache key the runner would use for a given set of
// key-file stats. Mirrors the runner's `computeCacheKey` input
// format (`<rel>\t<size>\t<mtimeMs>\n`) so the test can pin the
// `.done` marker path under the right cache dir.
function fakeHashKey(stats: Array<{ rel: string; size: number; mtimeMs: number }>): string {
  let hash = 0;
  for (const s of stats) {
    const input = `${s.rel}\t${s.size}\t${s.mtimeMs}\n`;
    for (let i = 0; i < input.length; i++) {
      hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
    }
  }
  return hash.toString(16).padStart(8, "0").slice(0, 16);
}

test("runSetup hits the cache when .done exists and is newer than every key file", async () => {
  // BOOP-202's exit criterion: "the second review hits the cache
  // after the first review ran". Cache key = hash of (size +
  // mtimeMs) per key file; the .done marker's mtimeMs is the
  // freshness signal.
  const now = 1_700_000_000_000;
  const key = fakeHashKey([
    { rel: "pnpm-lock.yaml", size: 100, mtimeMs: now - 1000 },
  ]);
  const { deps, execCalls, logs } = makeRunSetupDeps({
    stats: {
      [`${REPO}/.boop-cache/install/${key}/.done`]: { size: 24, mtimeMs: now },
      [`${REPO}/pnpm-lock.yaml`]: { size: 100, mtimeMs: now - 1000 },
    },
  });
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [
      {
        name: "install",
        run: "pnpm install",
        cache_key_files: ["pnpm-lock.yaml"],
      },
    ],
    test: [],
  };
  await runSetup(manifest, deps);
  assert.equal(execCalls.length, 0, "execFile must not be called on a cache hit");
  // The log line names the cache hit so an operator chasing
  // "why did the second review skip install?" sees the answer.
  assert.ok(
    logs.some((l) => /cache hit/.test(l.msg)),
    `expected a "cache hit" log line, got ${JSON.stringify(logs)}`,
  );
});

test("runSetup misses the cache when a key file's mtime is newer than .done", async () => {
  // The PR modified pnpm-lock.yaml after the first review ran,
  // so the second review must invalidate and re-run install.
  const now = 1_700_000_000_000;
  const key = fakeHashKey([
    { rel: "pnpm-lock.yaml", size: 120, mtimeMs: now },
  ]);
  const { deps, execCalls } = makeRunSetupDeps({
    stats: {
      // .done's mtimeMs is the OLD .done, pre-PR-edit. Even
      // though the cache dir exists, the freshness check fails
      // because pnpm-lock.yaml's mtime > .done's mtime.
      [`${REPO}/.boop-cache/install/${key}/.done`]: { size: 24, mtimeMs: now - 5000 },
      [`${REPO}/pnpm-lock.yaml`]: { size: 120, mtimeMs: now },
    },
  });
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [
      {
        name: "install",
        run: "pnpm install",
        cache_key_files: ["pnpm-lock.yaml"],
      },
    ],
    test: [],
  };
  await runSetup(manifest, deps);
  assert.equal(execCalls.length, 1);
});

test("runSetup misses the cache when .done is absent", async () => {
  // First review: no .done marker exists, so the runner
  // executes the step.
  const { deps, execCalls } = makeRunSetupDeps({
    stats: {
      [`${REPO}/pnpm-lock.yaml`]: { size: 100, mtimeMs: 1_700_000_000_000 },
    },
  });
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [
      {
        name: "install",
        run: "pnpm install",
        cache_key_files: ["pnpm-lock.yaml"],
      },
    ],
    test: [],
  };
  await runSetup(manifest, deps);
  assert.equal(execCalls.length, 1);
});

test("runSetup cache key shifts when a key file's size changes", async () => {
  // The cache key is hash(size + mtimeMs). A size-only change
  // (no mtime bump, e.g. a `touch -d` reset that kept the file's
  // size identical) wouldn't shift the key, but a normal edit
  // that grows the file produces a different key and therefore a
  // different cache directory.
  const hash1 = fakeCreateHash();
  const deps1: RunSetupDeps = {
    ...makeRunSetupDeps({}).deps,
    createHash: hash1.fn,
  };
  await runSetup(
    {
      version: 1,
      env: {},
      setup: [
        {
          name: "install",
          run: "x",
          cache_key_files: ["pnpm-lock.yaml"],
        },
      ],
      test: [],
    },
    {
      ...deps1,
      stat: async () => ({ size: 100, mtimeMs: 1_700_000_000_000 }),
    },
  );
  const hash2 = fakeCreateHash();
  const deps2: RunSetupDeps = {
    ...makeRunSetupDeps({}).deps,
    createHash: hash2.fn,
  };
  await runSetup(
    {
      version: 1,
      env: {},
      setup: [
        {
          name: "install",
          run: "x",
          cache_key_files: ["pnpm-lock.yaml"],
        },
      ],
      test: [],
    },
    {
      ...deps2,
      stat: async () => ({ size: 120, mtimeMs: 1_700_000_000_000 }),
    },
  );
  assert.notDeepEqual(
    hash1.updates,
    hash2.updates,
    "different size must produce different hash inputs",
  );
});

test("runSetup tolerates missing key files (cache still keyed against present ones)", async () => {
  // The PR deleted a key file entirely (renamed, say). The
  // cache key includes a `missing` marker for the deleted entry
  // so the next run still sees a shift, but the present files
  // continue to be hashed normally.
  const now = 1_700_000_000_000;
  // The hash includes a "missing" entry for pnpm-lock.yaml
  // (the stat() call inside computeCacheKey throws ENOENT,
  // which the runner catches and writes `<rel>\tmissing\n`).
  let hash = 0;
  const input = "pnpm-lock.yaml\tmissing\n";
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  const key = hash.toString(16).padStart(8, "0").slice(0, 16);
  const { deps, execCalls } = makeRunSetupDeps({
    stats: {
      [`${REPO}/.boop-cache/install/${key}/.done`]: { size: 24, mtimeMs: now },
      // pnpm-lock.yaml absent — the cache hit path checks the
      // .done marker's mtime against each present key file,
      // skipping missing ones.
    },
  });
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [
      {
        name: "install",
        run: "pnpm install",
        cache_key_files: ["pnpm-lock.yaml"],
      },
    ],
    test: [],
  };
  await runSetup(manifest, deps);
  assert.equal(execCalls.length, 0, "missing key files do not invalidate the cache");
});

// --- availableTestsMessage ----------------------------------------------

test("availableTestsMessage returns empty string for an empty manifest", async () => {
  // The narrator's prompt builder uses the empty string as
  // "omit the section entirely". A populated manifest renders a
  // fenced block the model can scan.
  assert.equal(availableTestsMessage(EMPTY_MANIFEST), "");
});

test("availableTestsMessage renders a fenced block with each test's name + command", async () => {
  const manifest: SetupManifest = {
    version: 1,
    env: {},
    setup: [],
    test: [
      { name: "unit", run: "pnpm test" },
      { name: "lint", run: "pnpm lint" },
    ],
  };
  const msg = availableTestsMessage(manifest);
  assert.match(msg, /<available-tests>/);
  assert.match(msg, /<\/available-tests>/);
  assert.match(msg, /- unit: `pnpm test`/);
  assert.match(msg, /- lint: `pnpm lint`/);
});

// --- isSetupManifestPath ------------------------------------------------

test("isSetupManifestPath matches the canonical `.boop/setup.yaml`", () => {
  assert.equal(isSetupManifestPath(`${REPO}/.boop/setup.yaml`, REPO), true);
});

test("isSetupManifestPath rejects siblings and nested variants", () => {
  // `.boop/setup.yaml` is the manifest. A file at
  // `.boop/setup.yaml.bak` / `.boop/sub/setup.yaml` /
  // `setup.yaml` is NOT the manifest; the read_file denylist
  // only catches the canonical path.
  assert.equal(isSetupManifestPath(`${REPO}/.boop/setup.yaml.bak`, REPO), false);
  assert.equal(isSetupManifestPath(`${REPO}/.boop/sub/setup.yaml`, REPO), false);
  assert.equal(isSetupManifestPath(`${REPO}/setup.yaml`, REPO), false);
  assert.equal(isSetupManifestPath(`${REPO}/src/foo.ts`, REPO), false);
});

test("isSetupManifestPath rejects paths outside repoDir", () => {
  // The denylist predicate compares relative paths, so an
  // absolute path outside repoDir cannot accidentally match.
  assert.equal(isSetupManifestPath("/etc/passwd", REPO), false);
  assert.equal(isSetupManifestPath(`${REPO}/../.boop/setup.yaml`, REPO), false);
});

test("isSetupManifestPath normalizes platform separators", () => {
  // On Windows the resolved path uses `\` separators; the
  // predicate splits on the host separator so both shapes work.
  // The test pins the split logic regardless of the host.
  const seg = path.sep;
  assert.equal(isSetupManifestPath(`${REPO}${seg}.boop${seg}setup.yaml`, REPO), true);
});
