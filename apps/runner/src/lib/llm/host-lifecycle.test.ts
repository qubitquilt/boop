// The runner must let Node exit naturally after releasing the embedded
// host. A test-process teardown could mask the leak, so use a child with
// no explicit exit and no host cleanup outside the production run().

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
    await getEngine({
      OPENROUTER_API_KEY: "test-key",
      BOOP_OPENCODE_LOCATION: ${JSON.stringify(scratch)},
    });
    await assert.rejects(run({ BOOP_RETRO_MODE: "1" }, { logWriter: () => {} }), /BOOP_RETRO_RUN_ID/);
    console.log("run settled");
  `;
  try {
    const { stdout } = await execFileAsync(process.execPath, [
      "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script,
    ], { timeout: 10_000 });
    assert.match(stdout, /run settled/, "the production run path completed before Node exited");
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
