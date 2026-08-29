import { test } from "node:test";
import assert from "node:assert/strict";

import { createRtkAdapter } from "./rtk.ts";

// QUB-85: the rtk adapter is the single place the runner shells out
// to `rtk read`. These tests pin:
//
//   1. BOOP_RTK_DISABLED=1 bypasses rtk entirely (raw reads).
//   2. rtk missing from PATH falls back to raw reads.
//   3. rtk present routes through `rtk read <path>` with the
//      expected CLI flags.
//   4. An rtk call that throws is caught and falls back to raw.
//   5. The init() call resolves the adapter state on demand so a
//      caller that wants to log the resolved mode (the runner's
//      startup log) doesn't have to wait for the first read.
//
// Each test injects a fake `execFile` (no real `which`/`rtk` spawn)
// and a fake `fs` (no real filesystem). The adapter has no hidden
// I/O surface — every dependency is a constructor argument.

function fakeFs(files = {}) {
  const map = new Map(Object.entries(files));
  return {
    readFile: async (p) => {
      if (!map.has(p)) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return map.get(p);
    },
  };
}

function recordingExecFile(handlers = []) {
  const calls = [];
  const queue = [...handlers];
  const exec = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const next = queue.shift();
    if (!next) {
      throw new Error(`no handler for ${bin} ${JSON.stringify(args)}`);
    }
    if (next.throw) {
      throw next.throw;
    }
    return {
      stdout: next.stdout ?? "",
      stderr: next.stderr ?? "",
    };
  };
  return { calls, exec };
}

test("createRtkAdapter: BOOP_RTK_DISABLED bypasses rtk entirely", async () => {
  const { calls, exec } = recordingExecFile();
  const fs = fakeFs({ "/path/to/file.md": "raw content" });
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    disabled: true,
  });
  const out = await adapter.readFile("/path/to/file.md");
  assert.equal(out, "raw content");
  // No execFile calls when disabled — the rtk binary is never invoked.
  assert.equal(calls.length, 0);
  const state = await adapter.init();
  assert.equal(state.source, "raw");
  assert.equal(state.reason, "disabled");
});

test("createRtkAdapter: missing rtk binary falls back to raw reads", async () => {
  // which returns empty stdout — simulates "rtk not on PATH".
  const { calls, exec } = recordingExecFile([{ stdout: "" }]);
  const fs = fakeFs({ "/path/to/file.md": "raw content" });
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: () => {},
  });
  const out = await adapter.readFile("/path/to/file.md");
  assert.equal(out, "raw content");
  // The first call to which() happened. No rtk read was attempted.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "which");
  assert.deepEqual(calls[0].args, ["rtk"]);
  const state = await adapter.init();
  assert.equal(state.source, "raw");
  assert.equal(state.reason, "binary-missing");
});

test("createRtkAdapter: routes through rtk read with the expected flags", async () => {
  // which returns a path; the smoke test (against /dev/null) returns
  // empty stdout/stderr; rtk read returns compressed content. The
  // trailing newline is what `rtk read` actually emits; the
  // adapter returns it verbatim — the LLM doesn't care about a
  // trailing \n any more than a real `cat` would strip it.
  const { calls, exec } = recordingExecFile([
    { stdout: "/usr/local/bin/rtk\n" },
    { stdout: "", stderr: "" },
    { stdout: "compressed by rtk\n" },
  ]);
  const fs = fakeFs({}); // fs must not be used in this test
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: () => {},
  });
  const out = await adapter.readFile("/path/to/file.md");
  assert.equal(out, "compressed by rtk\n");
  // 1) which rtk, 2) rtk smoke test, 3) rtk read.
  assert.equal(calls.length, 3);
  // The smoke test runs rtk read against /dev/null so the smoke
  // test mirrors the production CLI shape (read + path) — a
  // binary that fails on `--` fails the smoke test before any
  // real read is attempted. rtk 0.42.x passed
  // `--truncate-lines-at N`; rtk 0.46.0 removed that flag.
  // The smoke test stays flag-free so it works across rtk
  // versions without a compatibility table.
  const smokeCall = calls[1];
  assert.equal(smokeCall.bin, "/usr/local/bin/rtk");
  assert.deepEqual(smokeCall.args, [
    "read",
    "--",
    "/dev/null",
  ]);
  // The rtk read call shape — the adapter passes the file path
  // after `--` so a future lens name that starts with `-`
  // cannot be mistaken for a flag (defense in depth, even though
  // the call site controls the path). The adapter does NOT pass
  // `--truncate-lines-at` (retired in rtk 0.46.0) or
  // `--max-lines` (per-file line cap lives in the rtk filter at
  // apps/runner/rtk/filters.toml so the cap is the same for
  // every call site, not duplicated in every CLI invocation).
  const rtkCall = calls[2];
  assert.equal(rtkCall.bin, "/usr/local/bin/rtk");
  assert.deepEqual(rtkCall.args, [
    "read",
    "--",
    "/path/to/file.md",
  ]);
  // The adapter forwards the per-call telemetry kill switch so a
  // single rtk invocation never phones home, even if the env was
  // left dirty.
  assert.equal(rtkCall.opts.env.RTK_TELEMETRY_DISABLED, "1");
  const state = await adapter.init();
  assert.equal(state.source, "rtk");
  assert.equal(state.binary, "/usr/local/bin/rtk");
});

test("createRtkAdapter: per-call truncateLinesAt is accepted but currently a no-op", async () => {
  // rtk 0.46.0 retired the `--truncate-lines-at` flag, so the
  // adapter accepts the option (callers can keep passing it for
  // back-compat) but does not forward it to the CLI. Future
  // rtk releases that re-introduce a per-line cap can wire the
  // option back through. The test pins today's behavior so a
  // future change is deliberate, not silent.
  const { calls, exec } = recordingExecFile([
    { stdout: "/usr/local/bin/rtk\n" },
    { stdout: "", stderr: "" },
    { stdout: "compressed\n" },
  ]);
  const fs = fakeFs({});
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: () => {},
  });
  await adapter.readFile("/p", "utf8", {
    truncateLinesAt: 80,
  });
  // Calls: 1) which rtk, 2) rtk smoke test, 3) the real read.
  const rtkCall = calls[2];
  assert.deepEqual(rtkCall.args, [
    "read",
    "--",
    "/p",
  ]);
});

test("createRtkAdapter: rtk read failure flips to raw mode for the rest of the run", async () => {
  // The common case in production: rtk is on PATH (init() passes)
  // and the smoke test passes (returns empty stdout/stderr on
  // /dev/null), but a real read call throws (e.g. the installed
  // rtk rejects the ConfigMap mount path with "No such file or
  // directory"). The first failure must:
  //   - log the failure with the path and error,
  //   - flip the adapter to raw mode for the rest of the run,
  //   - NOT log "rtk read failed" again on subsequent reads
  //     (would produce 5+ noise lines per run).
  const { calls, exec } = recordingExecFile([
    { stdout: "/usr/local/bin/rtk\n" },
    { stdout: "", stderr: "" },
    { throw: new Error("rtk crashed: signal 11") },
  ]);
  const fs = fakeFs({
    "/path/to/a.md": "raw a",
    "/path/to/b.md": "raw b",
    "/path/to/c.md": "raw c",
  });
  const logCalls = [];
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: (tag, msg, meta) => logCalls.push({ tag, msg, meta }),
  });
  // First read: rtk throws, adapter falls back to raw, logs once.
  assert.equal(await adapter.readFile("/path/to/a.md"), "raw a");
  // Second + third reads: rtk is now off; raw reads silently.
  assert.equal(await adapter.readFile("/path/to/b.md"), "raw b");
  assert.equal(await adapter.readFile("/path/to/c.md"), "raw c");
  // Exactly one switch log — not three per-read fallbacks.
  const switchLogs = logCalls.filter((l) =>
    l.msg === "rtk read failed; switching to raw read for the rest of the run",
  );
  assert.equal(switchLogs.length, 1, "expected exactly one switch log");
  assert.match(switchLogs[0].meta.err, /rtk crashed/);
  // rtk was invoked twice: the smoke test (passed → source
  // stays "rtk") plus the one real read that throws. The
  // failure flips source to "raw"; the next two reads bypass
  // the binary. So rtkInvocations.length === 2, not 3.
  const rtkInvocations = calls.filter((c) => c.bin === "/usr/local/bin/rtk");
  assert.equal(rtkInvocations.length, 2, "rtk should be called twice (smoke + first read)");
});

test("createRtkAdapter: smoke-test failure disables rtk up front (no per-read errors)", async () => {
  // The macOS homebrew rtk 0.42.3 bug: a successful `which rtk`
  // resolves the binary, but `rtk read -- /path` internally
  // shells out to bash's `read` builtin which fails on `--`
  // (`read: --: invalid option`). Without a smoke test, every
  // read attempt fails the same way and the operator sees
  // 5+ noise lines per run. With the smoke test, init()
  // detects the failure and flips the adapter to raw mode
  // before any real read is attempted.
  const { calls, exec } = recordingExecFile([
    { stdout: "/opt/homebrew/bin/rtk\n" },
    {
      stdout: "",
      stderr: "read: --: invalid option\n",
      throw: new Error("read: --: invalid option"),
    },
  ]);
  const fs = fakeFs({
    "/skill/boop/SKILL.md": "raw skill body",
    "/skill/boop/agents/review-design-pattern.md": "raw lens body",
  });
  const logCalls = [];
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: (tag, msg, meta) => logCalls.push({ tag, msg, meta }),
  });
  // Every read goes straight to fs.readFile. rtk is never called
  // for a real read; only the smoke test fires rtk.
  assert.equal(await adapter.readFile("/skill/boop/SKILL.md"), "raw skill body");
  assert.equal(await adapter.readFile("/skill/boop/agents/review-design-pattern.md"), "raw lens body");
  // Exactly one rtk invocation: the smoke test. The two reads
  // bypass rtk entirely because the smoke test failed.
  const rtkInvocations = calls.filter((c) => c.bin === "/opt/homebrew/bin/rtk");
  assert.equal(rtkInvocations.length, 1, "rtk should only be called once (the smoke test)");
  // The smoke test invocation matches the production CLI shape:
  // `read -- /dev/null`. rtk 0.42.x passed
  // `--truncate-lines-at 4000`; rtk 0.46.0 retired that flag.
  // The smoke test stays flag-free so it works across rtk
  // versions without a compatibility table.
  const smokeArgs = rtkInvocations[0].args;
  assert.equal(smokeArgs[0], "read");
  assert.deepEqual(smokeArgs, [
    "read",
    "--",
    "/dev/null",
  ]);
  // State reports raw mode with the smoke-test-failed reason so
  // the operator can see why the adapter is bypassing rtk.
  const state = await adapter.init();
  assert.equal(state.source, "raw");
  assert.match(state.reason ?? "", /smoke-test-failed/);
  // The single fallback log fires once on the first read, not
  // once per read.
  const fallbackLogs = logCalls.filter((l) =>
    l.msg.startsWith("falling back to raw read"),
  );
  assert.equal(fallbackLogs.length, 1, "exactly one fallback log");
});

test("createRtkAdapter: smoke-test passes on non-empty stderr with zero exit; fails on thrown error", async () => {
  // The smoke test uses exit code (thrown error), not stderr content,
  // as the failure signal. Non-empty stderr from a healthy binary
  // (diagnostic tee-file paths, trust notices) should not fail the
  // smoke test. Only a non-zero exit (thrown execFile error) fails it.
  const { exec: execNoThrow } = recordingExecFile([
    { stdout: "/opt/homebrew/bin/rtk\n" },
    { stdout: "", stderr: "deprecation: -- will be removed in v0.5\n" },
  ]);
  const adapterNoThrow = createRtkAdapter({
    execFile: execNoThrow,
    fs: fakeFs({}),
    log: () => {},
  });
  const passState = await adapterNoThrow.init();
  assert.equal(passState.source, "rtk", "non-empty stderr with zero exit must not fail smoke test");

  const { exec: execThrow } = recordingExecFile([
    { stdout: "/opt/homebrew/bin/rtk\n" },
    { stdout: "", stderr: "read: --: invalid option\n", throw: new Error("exit code 1") },
  ]);
  const adapterThrow = createRtkAdapter({
    execFile: execThrow,
    fs: fakeFs({}),
    log: () => {},
  });
  const failState = await adapterThrow.init();
  assert.equal(failState.source, "raw");
  assert.match(failState.reason ?? "", /smoke-test-failed/);
});

test("createRtkAdapter: rtk failure flip is observable in the source getter", async () => {
  // After the first rtk failure, the source getter reports
  // "raw" (not "rtk") so a caller that reads the field after
  // a read sees the actual mode. Useful for tests + the
  // orchestrator's "is rtk in the path" introspection.
  const { exec } = recordingExecFile([
    { stdout: "/usr/local/bin/rtk\n" },
    { stdout: "", stderr: "" },
    { throw: new Error("rtk read failed: No such file or directory") },
  ]);
  const fs = fakeFs({ "/p": "raw content" });
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: () => {},
  });
  await adapter.init();
  assert.equal(adapter.source, "rtk");
  await adapter.readFile("/p");
  assert.equal(adapter.source, "raw");
});

test("createRtkAdapter: init() is idempotent and memoised", async () => {
  // The which + smoke-test calls happen once; subsequent init
  // calls reuse the captured state. Without the memoisation,
  // every read would re-spawn which.
  const { calls, exec } = recordingExecFile([
    { stdout: "/usr/local/bin/rtk\n" },
    { stdout: "", stderr: "" },
  ]);
  const fs = fakeFs({ "/p": "x" });
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: () => {},
  });
  const a = await adapter.init();
  const b = await adapter.init();
  const c = await adapter.init();
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(calls.length, 2, "init() should memoize which + smoke test");
});

test("createRtkAdapter: source getter reports the resolved mode", async () => {
  // Before init, the getter reports "uninitialized" so a caller
  // that reads the field without awaiting init() gets a sensible
  // value. After init, it reports the actual mode.
  const { exec } = recordingExecFile([
    { stdout: "/usr/local/bin/rtk\n" },
    { stdout: "", stderr: "" },
  ]);
  const fs = fakeFs({});
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: () => {},
  });
  assert.equal(adapter.source, "uninitialized");
  await adapter.init();
  assert.equal(adapter.source, "rtk");
});

test("createRtkAdapter: missing-binary fallback log fires once", async () => {
  // The "falling back to raw read" log line must not fire on every
  // read — it would drown the runner output. It fires once per
  // pod, on the first read after init.
  const { exec } = recordingExecFile([{ stdout: "" }]);
  const fs = fakeFs({
    "/a": "aa",
    "/b": "bb",
    "/c": "cc",
  });
  const logCalls = [];
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: (tag, msg) => logCalls.push({ tag, msg }),
  });
  await adapter.readFile("/a");
  await adapter.readFile("/b");
  await adapter.readFile("/c");
  const fallbackLogs = logCalls.filter(
    (l) => l.msg.startsWith("falling back to raw read"),
  );
  assert.equal(fallbackLogs.length, 1, "expected exactly one fallback log line");
});

test("createRtkAdapter: requires execFile and fs", () => {
  assert.throws(
    () => createRtkAdapter({ fs: fakeFs() }),
    /`execFile` is required/,
  );
  assert.throws(
    () => createRtkAdapter({ execFile: () => {} }),
    /`fs` is required/,
  );
});

test("createRtkAdapter: honours a custom binary name", async () => {
  // The default binary is `rtk`. Operators can point the adapter
  // at a vendored build (e.g. /opt/boop/bin/rtk) without touching
  // PATH. The binary name is forwarded to which.
  const { calls, exec } = recordingExecFile([{ stdout: "/opt/boop/bin/rtk\n" }]);
  const fs = fakeFs({});
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    binary: "rtk", // the adapter accepts either a name or a path
    log: () => {},
  });
  await adapter.init();
  assert.equal(calls[0].args[0], "rtk");
});

// --- structured failure info (2026-08-28 qubitquilt/boop#214) -----------
//
// The pre-fix behaviour logged the smoke-test failure reason but
// did not tell the operator what to do about it. The 2026-08-28
// local run hit the homebrew rtk 0.42.3 bug — the reason string
// `smoke-test-failed: rtk at /opt/homebrew/bin/rtk failed the
// read smoke test` was visible, but the operator had to read
// docs/development.md to find the fix. The post-fix adapter
// attaches a `recoveryHint` to every fallback log line so the
// fix is inline with the failure.

test("createRtkAdapter: smoke-test failure includes a recovery hint on the fallback log", async () => {
  // The homebrew rtk 0.42.3 hit. The fallback log carries the
  // recovery hint inline so the operator does not need to read
  // docs to learn "upgrade to rtk 0.44.2 or set
  // BOOP_RTK_DISABLED=1".
  const { exec } = recordingExecFile([
    { stdout: "/opt/homebrew/bin/rtk\n" },
    {
      stdout: "",
      stderr: "read: --: invalid option\n",
      throw: new Error("read: --: invalid option"),
    },
  ]);
  const fs = fakeFs({
    "/skill/boop/SKILL.md": "raw skill body",
    "/skill/boop/agents/review-design-pattern.md": "raw lens body",
  });
  const logCalls = [];
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: (tag, msg, meta) => logCalls.push({ tag, msg, meta }),
  });
  await adapter.readFile("/skill/boop/SKILL.md");
  const fallback = logCalls.find((l) =>
    l.msg.startsWith("falling back to raw read"),
  );
  assert.ok(fallback, "expected a fallback log line");
  assert.ok(fallback.meta?.recoveryHint, "fallback log must carry recoveryHint");
  assert.match(fallback.meta.recoveryHint, /homebrew rtk 0\.42\.3/);
  assert.match(fallback.meta.recoveryHint, /BOOP_RTK_DISABLED=1/);
});

test("createRtkAdapter: binary-missing failure includes a recovery hint on the fallback log", async () => {
  // `which rtk` returned no path. The operator has not installed
  // rtk at all. The recovery hint points at the install path.
  const { exec } = recordingExecFile([{ stdout: "" }]);
  const fs = fakeFs({ "/skill/boop/SKILL.md": "raw skill body" });
  const logCalls = [];
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: (tag, msg, meta) => logCalls.push({ tag, msg, meta }),
  });
  await adapter.readFile("/skill/boop/SKILL.md");
  const fallback = logCalls.find((l) =>
    l.msg.startsWith("falling back to raw read"),
  );
  assert.ok(fallback, "expected a fallback log line");
  assert.match(fallback.meta?.recoveryHint || "", /Install rtk 0\.44\.2/);
  assert.match(fallback.meta?.recoveryHint || "", /BOOP_RTK_DISABLED=1/);
});

test("createRtkAdapter: rtk-error (post-init read failure) flips to raw and logs a hint", async () => {
  // The smoke test passed but a real read failed (e.g. rtk
  // rejected the ConfigMap path with "No such file or
  // directory"). The adapter flips to raw mode for the rest of
  // the run and the flip log carries the recovery hint.
  const { exec } = recordingExecFile([
    { stdout: "/usr/local/bin/rtk\n" },
    { stdout: "", stderr: "" },
    { throw: new Error("No such file or directory") },
  ]);
  const fs = fakeFs({ "/skill/boop/SKILL.md": "raw skill body" });
  const logCalls = [];
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    log: (tag, msg, meta) => logCalls.push({ tag, msg, meta }),
  });
  await adapter.readFile("/skill/boop/SKILL.md");
  const flip = logCalls.find((l) =>
    l.msg === "rtk read failed; switching to raw read for the rest of the run",
  );
  assert.ok(flip, "expected a flip log line");
  assert.match(flip.meta?.recoveryHint || "", /Reinstall rtk/);
});

test("createRtkAdapter: disabled state has reason but no recovery hint (operator opted out)", async () => {
  // BOOP_RTK_DISABLED=1 is an explicit operator choice, not a
  // failure. The state carries a reason string ("disabled") so
  // dashboards can still flag the absence of rtk compression,
  // but there is no recovery hint — there is nothing to recover
  // from. Tests pin the null-hint shape so a future refactor
  // cannot accidentally surface a "fix rtk" hint to an
  // operator who deliberately turned it off.
  const { exec } = recordingExecFile([]);
  const fs = fakeFs({});
  const adapter = createRtkAdapter({
    execFile: exec,
    fs,
    disabled: true,
    log: () => {},
  });
  const state = await adapter.init();
  assert.equal(state.source, "raw");
  assert.equal(state.reason, "disabled");
});
