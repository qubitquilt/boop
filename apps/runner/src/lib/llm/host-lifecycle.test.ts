// The runner must let Node exit naturally after releasing the embedded
// host. A test-process teardown could mask the leak, so use a child with
// no explicit exit and no host cleanup outside the production run().
//
// The child prints a milestone with elapsed milliseconds before each
// phase, so a timeout shows whether it stalled in startup or never
// exited after "run settled". The 10s execFile timeout is the
// hang-detection bound, unchanged: a leaked handle hangs indefinitely,
// so raising it would only delay leak detection, not fix a slow start.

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
    try {
      ({ stdout } = await execFileAsync(process.execPath, [
        "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script,
      ], { timeout: 10_000 }));
    } catch (error) {
      const childStdout = (error as { stdout?: unknown }).stdout;
      const childStderr = (error as { stderr?: unknown }).stderr;
      assert.fail(
        "child did not exit naturally within the 10000ms hang-detection bound.\n" +
        `stdout:\n${typeof childStdout === "string" ? childStdout : ""}\n` +
        `stderr:\n${typeof childStderr === "string" ? childStderr : ""}`,
      );
    }
    let previousMs = 0;
    for (const label of ["start", "engine-ready", "run settled", "awaiting-natural-exit"]) {
      const match = new RegExp(`^${label} elapsed=(\\d+)ms$`, "m").exec(stdout);
      assert.ok(match, `missing milestone "${label}" in child stdout:\n${stdout}`);
      const elapsedMs = Number(match[1]);
      assert.ok(elapsedMs >= previousMs, `milestone "${label}" elapsed=${elapsedMs}ms went backwards`);
      previousMs = elapsedMs;
    }
    assert.match(stdout, /run settled/, "the production run path completed before Node exited");
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
