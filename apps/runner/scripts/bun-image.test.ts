// Tests for the bun stage's architecture-to-asset mapping
// (apps/runner/Dockerfile).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import {
  assignment,
  checksumVerification,
  downloadUrl,
  extractArchitectureCase,
  extractStageBody,
  readRunnerDockerfile,
  withoutArchitectureCase,
} from "./dockerfile-stage.ts";

const dockerfile = readRunnerDockerfile();
const bunStage = extractStageBody(dockerfile, "bun");
const architectureCase = extractArchitectureCase(bunStage);
// The stage without the case block: what the build does with the
// asset the block picked.
const consumer = withoutArchitectureCase(bunStage, architectureCase);

function resolveAsset(arch: string): string {
  const output = execFileSync("sh", ["-c", `${architectureCase}\nprintf '%s\\n' "$BUN_ASSET"`], {
    env: { TARGETARCH: arch },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return output.trim();
}

test("the bun image maps Docker amd64 to the baseline x64 asset", () => {
  // BOOP-460: the default x64 build needs AVX2 and faults on the native
  // x86-64 builder, which has AVX but no AVX2. The baseline build omits
  // the AVX2 code paths and runs there.
  assert.equal(resolveAsset("amd64"), "bun-linux-x64-baseline");
});

test("the bun image keeps the arm64 asset", () => {
  // arm64 has no AVX2 requirement, so it keeps the default build.
  assert.equal(resolveAsset("arm64"), "bun-linux-aarch64");
});

test("the bun image rejects unsupported architectures", () => {
  assert.throws(() => resolveAsset("riscv64"), { status: 1 });
});

test("the bun stage assigns the asset only inside the architecture case", () => {
  // The case block picks the asset. A stage that reassigned it
  // afterwards would download the default AVX2 build again on the
  // native x86-64 builder while every mapping assertion above still
  // passed, so nothing outside the case block may assign it.
  assert.doesNotMatch(consumer, /\bBUN_ASSET\s*=/);
});

test("the bun stage downloads the asset the architecture case picked", () => {
  // The download URL must name the variable, not merely share a
  // line with it: a hard-coded URL with the variable somewhere else
  // in the command would fetch the wrong archive while every
  // mapping assertion above still passed.
  const url = downloadUrl(consumer);
  assert.ok(url, "the bun stage must download a quoted URL");
  assert.match(url, /\$\{BUN_ASSET\}/);
});

test("the bun stage verifies the checksum of the asset the architecture case picked", () => {
  // The expected checksum comes out of the release's own checksum
  // file, selected by the asset the case block picked, and the
  // download is verified against it.
  const expected = assignment(consumer, "BUN_SHA");
  assert.ok(expected, "the bun stage must derive the expected checksum");
  assert.match(expected, /\$\{BUN_ASSET\}/);
  const verification = checksumVerification(consumer);
  assert.ok(verification, "the bun stage must verify the archive checksum");
  assert.match(verification, /\$\{BUN_SHA\}/);
});
