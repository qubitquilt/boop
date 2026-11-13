// #1004: the fixed replay sample's comparison evidence.
//
// The first test replays the committed sample and requires the posted
// output to be byte-identical to the recording's expected shape. The
// second copies the sample, changes one posted field, and requires the
// verifier to report the difference — the comparison is sensitive to a
// pure-stage output change, which is the exit criterion's other half.

import { test } from "node:test";
import assert from "node:assert/strict";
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

test("the comparison reports a changed posted field", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-replay-sample-"));
  try {
    await fs.cp(SAMPLE, dir, { recursive: true });
    const expectedPath = path.join(dir, "expected.json");
    const expected = JSON.parse(await fs.readFile(expectedPath, "utf8")) as {
      posted: { summary: string };
      posted_sha256: string;
    };
    expected.posted.summary += "\nA pure-stage change appended this line.";
    await fs.writeFile(expectedPath, JSON.stringify(expected, null, 2) + "\n");
    const result = await verifyReplaySample(dir);
    assert.equal(result.matches, false);
    assert.equal(
      result.differences.some((difference) => difference.includes("posted")),
      true,
      result.differences.join("; "),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});