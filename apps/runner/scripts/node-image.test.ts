// Tests for the Node stage's architecture-to-asset mapping
// (apps/runner/Dockerfile).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import {
  extractChecksumVerification,
  extractDownloads,
  parseStage,
  readRunnerDockerfile,
} from "./dockerfile-stage.ts";

const { body: nodeStage, architectureCase, stageWithoutCase } = parseStage(readRunnerDockerfile(), "node");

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
  assert.doesNotMatch(stageWithoutCase, /\bNODE_ARCH\s*=/);
  assert.doesNotMatch(stageWithoutCase, /\bNODE_SHA\s*=/);
});

test("the Node stage downloads the archive the architecture case picked", () => {
  // The download URL must name the variable, not merely share a
  // line with it: a hard-coded URL with the variable somewhere else
  // in the command would fetch the wrong archive while every
  // mapping assertion above still passed.
  const archive = extractDownloads(stageWithoutCase).find((d) => d.url.includes("${NODE_ARCH}"));
  assert.ok(archive, "the Node stage must download the archive the case picked");
  assert.match(archive.url, /\$\{NODE_ARCH\}/);
});

test("the Node stage verifies the file it downloaded", () => {
  // The file the checksum is checked against has to be the file the
  // archive was written to. A stage that verified some other file
  // would report OK for an archive nobody checked.
  const archive = extractDownloads(stageWithoutCase).find((d) => d.url.includes("${NODE_ARCH}"));
  assert.ok(archive?.target, "the archive download must write to a file");
  const verification = extractChecksumVerification(stageWithoutCase);
  assert.ok(verification, "the Node stage must verify the archive checksum");
  assert.ok(
    verification.includes(archive.target),
    `the checksum is checked against ${verification}, not against ${archive.target}`,
  );
});

test("the Node stage verifies the checksum the architecture case picked", () => {
  // And the checksum that gets verified must be the one the case
  // block picked: a stage that verified a hard-coded checksum would
  // accept the wrong archive.
  const verification = extractChecksumVerification(stageWithoutCase);
  assert.ok(verification, "the Node stage must verify the archive checksum");
  assert.match(verification, /\$\{NODE_SHA\}/);
});
