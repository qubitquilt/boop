import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
const nodeStage = dockerfile.match(/^FROM .+ AS node\n([\s\S]*?)(?=^FROM )/m)?.[1];
assert.ok(nodeStage, "the Node image stage must exist");
const architectureCase = nodeStage.replace(/\\\r?\n/g, "\n").match(/case [\s\S]*?esac;/)?.[0];
assert.ok(architectureCase, "the Node stage must map Docker architectures to Node assets");

function argument(name: string): string {
  const value = nodeStage!.match(new RegExp(`^ARG ${name}=(.+)$`, "m"))?.[1];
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
