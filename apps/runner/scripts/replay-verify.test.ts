// #1004: the fixed replay sample's comparison evidence.
//
// The first test replays the committed sample and requires the posted
// output to be byte-identical to the recording's expected shape. The
// second copies the sample and mutates the recorded response (keeping
// its ledger digest valid), then requires the verifier to name the posted
// field that changed — the comparison is sensitive to a pure-stage output
// change, which is the exit criterion's other half.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { verifyReplaySample } from "./replay-verify.ts";

const SAMPLE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../benchmark/replay/pure-stage-sample",
);

test("the fixed replay sample reproduces its posted output", async () => {
  const result = await verifyReplaySample(SAMPLE);
  assert.equal(result.matches, true, result.differences.join("; "));
  assert.equal(result.posted_sha256, result.expected_posted_sha256);
  assert.equal(result.unused_recorded_rows, 0);
});

test("the comparison names the posted field that changed", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-replay-sample-"));
  try {
    await fs.cp(SAMPLE, dir, { recursive: true });
    const ledgerPath = path.join(dir, "model-calls.jsonl");
    const row = JSON.parse(await fs.readFile(ledgerPath, "utf8")) as {
      response_filename: string;
      response_sha256: string;
    };
    const responsePath = path.join(dir, "artifacts", row.response_filename);
    const response = JSON.parse(await fs.readFile(responsePath, "utf8")) as {
      response: { text: string };
    };
    response.response.text = response.response.text.replace(
      "## TL;DR\n",
      "## TL;DR\nA pure-stage change appended this line.\n",
    );
    const bytes = Buffer.from(JSON.stringify(response));
    await fs.writeFile(responsePath, bytes);
    row.response_sha256 = createHash("sha256").update(bytes).digest("hex");
    await fs.writeFile(ledgerPath, JSON.stringify(row) + "\n");

    const result = await verifyReplaySample(dir);
    assert.equal(result.matches, false);
    assert.equal(
      result.differences.some((difference) =>
        difference.startsWith("posted summary:"),
      ),
      true,
      result.differences.join("; "),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});