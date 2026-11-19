import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
const bunStage = dockerfile.match(/^FROM .+ AS bun\n([\s\S]*?)(?=^FROM )/m)?.[1];
assert.ok(bunStage, "the bun image stage must exist");
const architectureCase = bunStage.replace(/\\\r?\n/g, "\n").match(/case [\s\S]*?esac;/)?.[0];
assert.ok(architectureCase, "the bun stage must map Docker architectures to bun assets");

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
