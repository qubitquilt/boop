// Tests for the Node stage's architecture-to-asset mapping
// (apps/runner/Dockerfile).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { extractArchitectureCase, extractStageBody, readRunnerDockerfile } from "./dockerfile-stage.ts";

const dockerfile = readRunnerDockerfile();
const nodeStage = extractStageBody(dockerfile, "node");
const architectureCase = extractArchitectureCase(nodeStage);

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
