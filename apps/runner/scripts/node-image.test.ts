// Tests for the Node stage's architecture-to-asset mapping
// (apps/runner/Dockerfile).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import {
  checksumVerification,
  downloadUrl,
  extractArchitectureCase,
  extractStageBody,
  readRunnerDockerfile,
  withoutArchitectureCase,
} from "./dockerfile-stage.ts";

const dockerfile = readRunnerDockerfile();
const nodeStage = extractStageBody(dockerfile, "node");
const architectureCase = extractArchitectureCase(nodeStage);
// The stage without the case block: what the build does with the
// architecture and checksum the block picked.
const consumer = withoutArchitectureCase(nodeStage, architectureCase);

function argument(name: string): string {
  const value = nodeStage.match(new RegExp(`^ARG ${name}=(.+)$`, "m"))?.[1];
  assert.ok(value, `the Node stage must pin ${name}`);
  return value;
}

function resolveArchitecture(arch: string): string[] {
  const output = execFileSync("sh", ["-c", `${architectureCase}\nprintf '%s\\n' "$NODE_ARCH" "$NODE_SHA"`], {
    env: {
      TARGETARCH: arch,
      NODE_SHA256_ARM64: argument("NODE_SHA256_ARM64"),
      NODE_SHA256_AMD64: argument("NODE_SHA256_AMD64"),
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return output.trim().split("\n");
}

test("the Node image maps Docker amd64 to the official x64 asset and checksum", () => {
  const [arch, sha] = resolveArchitecture("amd64");
  assert.equal(arch, "x64", "Node publishes linux-x64, not linux-amd64");
  assert.equal(sha, argument("NODE_SHA256_AMD64"));
  assert.match(sha!, /^[0-9a-f]{64}$/);
});

test("the Node image keeps the arm64 asset and checksum", () => {
  const [arch, sha] = resolveArchitecture("arm64");
  assert.equal(arch, "arm64");
  assert.equal(sha, argument("NODE_SHA256_ARM64"));
  assert.match(sha!, /^[0-9a-f]{64}$/);
});

test("the Node image rejects unsupported architectures", () => {
  assert.throws(() => resolveArchitecture("riscv64"), { status: 1 });
});

test("the Node stage assigns the architecture only inside the architecture case", () => {
  // The case block picks the architecture and the checksum. A stage
  // that reassigned them afterwards would download the wrong archive
  // while every mapping assertion above still passed, so nothing
  // outside the case block may assign them.
  assert.doesNotMatch(consumer, /\bNODE_ARCH\s*=/);
  assert.doesNotMatch(consumer, /\bNODE_SHA\s*=/);
});

test("the Node stage downloads the archive the architecture case picked", () => {
  // The download URL must name the variable, not merely share a
  // line with it: a hard-coded URL with the variable somewhere else
  // in the command would fetch the wrong archive while every
  // mapping assertion above still passed.
  const url = downloadUrl(consumer);
  assert.ok(url, "the Node stage must download a quoted URL");
  assert.match(url, /\$\{NODE_ARCH\}/);
});

test("the Node stage verifies the checksum the architecture case picked", () => {
  // And the checksum that gets verified must be the one the case
  // block picked: a stage that verified a hard-coded checksum would
  // accept the wrong archive.
  const verification = checksumVerification(consumer);
  assert.ok(verification, "the Node stage must verify the archive checksum");
  assert.match(verification, /\$\{NODE_SHA\}/);
});
