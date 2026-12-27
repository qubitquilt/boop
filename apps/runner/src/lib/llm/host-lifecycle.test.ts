// The runner must let Node exit naturally after releasing the embedded
// host. A test-process teardown could mask the leak, so use a child with
// no explicit exit and no host cleanup outside the production run().
//
// The child prints a milestone with elapsed milliseconds before each
// phase, so a failure shows the last milestone reached: a timeout
// kill is a genuine hang within the bound, while a child that exits
// or throws first (before "run settled") is a startup crash and is
// reported as such, with its exit code/signal. The 10s execFile
// timeout is the hang-detection bound, unchanged: a leaked handle
// hangs indefinitely, so raising it would only delay leak
// detection, not fix a slow start.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

test("a runner process exits naturally after closing an embedded host", async () => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "boop-host-exit-"));
  const script = `
    import assert from "node:assert/strict";
    import { getEngine } from ${JSON.stringify(new URL("./host.ts", import.meta.url).href)};
    import { run } from ${JSON.stringify(new URL("../../index.ts", import.meta.url).href)};
    const started = performance.now();
    const milestone = (label) =>
      console.log(label + " elapsed=" + Math.round(performance.now() - started) + "ms");
    milestone("start");
    await getEngine({
      OPENROUTER_API_KEY: "test-key",
      BOOP_OPENCODE_LOCATION: ${JSON.stringify(scratch)},
    });
    milestone("engine-ready");
    await assert.rejects(run({ BOOP_RETRO_MODE: "1" }, { logWriter: () => {} }), /BOOP_RETRO_RUN_ID/);
    milestone("run settled");
    milestone("awaiting-natural-exit");
  `;
  try {
    let stdout = "";
    const parentStartedAt = Date.now();
    try {
      ({ stdout } = await execFileAsync(process.execPath, [
        "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script,
      ], { timeout: 10_000 }));
    } catch (error) {
      const failure = error as {
        stdout?: unknown; stderr?: unknown; code?: unknown; signal?: unknown; killed?: unknown;
      };
      const childStdout = typeof failure.stdout === "string" ? failure.stdout : "";
      const childStderr = typeof failure.stderr === "string" ? failure.stderr : "";
      const elapsedMs = Date.now() - parentStartedAt;
      const milestones = childStdout.split("\n").filter(
        (line) => /^(?:start|engine-ready|run settled|awaiting-natural-exit) elapsed=\d+ms$/.test(line),
      );
      const lastMilestone = milestones[milestones.length - 1] ?? "(no milestone printed)";
      const settled = milestones.some((line) => line.startsWith("run settled "));
      const detail =
        `code=${String(failure.code ?? null)} signal=${String(failure.signal ?? null)} ` +
        `killed=${String(Boolean(failure.killed))} parent elapsed=${elapsedMs}ms ` +
        `last milestone: ${lastMilestone}\n` +
        `stdout:\n${childStdout}\nstderr:\n${childStderr}`;
      // execFile sets killed=true only when the timeout kill fires;
      // a fast exit/throw leaves it false with the real code/signal.
      if (failure.killed) {
        assert.fail(
          "child did not exit naturally within the 10000ms hang-detection bound " +
          `(timed out and was killed; ${settled ? "run had settled but the process did not exit" : "no run-settled milestone by the bound"}).\n${detail}`,
        );
      }
      assert.fail(
        `child exited before natural exit (${settled ? "after the run-settled milestone" : "before the run-settled milestone — startup crash or early exit"}) ` +
        `in ${elapsedMs}ms, well before the 10000ms hang-detection bound.\n${detail}`,
      );
    }
    let cursor = 0;
    for (const label of ["start", "engine-ready", "run settled", "awaiting-natural-exit"]) {
      const at = stdout.indexOf(`${label} elapsed=`, cursor);
      assert.notEqual(
        at,
        -1,
        `missing or out-of-order milestone "${label}" in child stdout:\n${stdout}`,
      );
      const eol = stdout.indexOf("\n", at);
      assert.match(
        stdout.slice(at, eol === -1 ? undefined : eol),
        new RegExp(`^${label} elapsed=\\d+ms$`),
        `malformed milestone "${label}" in child stdout:\n${stdout}`,
      );
      cursor = eol === -1 ? stdout.length : eol + 1;
    }
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
