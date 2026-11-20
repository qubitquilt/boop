// Tests for the bun stage's architecture-to-asset mapping
// (apps/runner/Dockerfile).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import {
  extractAssignment,
  extractGrepFile,
  extractVerifiedFile,
  extractChecksumVerification,
  extractDownloads,
  parseStage,
  readRunnerDockerfile,
} from "./dockerfile-stage.ts";

const { architectureCase, stageWithoutCase } = parseStage(readRunnerDockerfile(), "bun");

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
  assert.doesNotMatch(stageWithoutCase, /\bBUN_ASSET\s*=/);
});

test("the bun stage downloads the asset the architecture case picked", () => {
  // The download URL must name the variable, not merely share a
  // line with it: a hard-coded URL with the variable somewhere else
  // in the command would fetch the wrong archive while every
  // mapping assertion above still passed.
  const archive = extractDownloads(stageWithoutCase).find((d) => d.url.includes("${BUN_ASSET}"));
  assert.ok(archive, "the bun stage must download the archive the case picked");
  assert.match(archive.url, /\$\{BUN_ASSET\}/);
});

test("the bun stage downloads the release sums for the same release", () => {
  // The checksum has to come from the release the archive came from.
  // A sums file from another release would verify the archive
  // against a checksum that does not belong to it.
  const downloads = extractDownloads(stageWithoutCase);
  const archive = downloads.find((d) => d.url.includes("${BUN_ASSET}"));
  const sums = downloads.find((d) => d.url.includes("SHASUMS256"));
  assert.ok(archive, "the bun stage must download the archive");
  assert.ok(sums, "the bun stage must download the release sums");
  const release = archive.url.slice(0, archive.url.lastIndexOf("/") + 1);
  assert.ok(sums.url.startsWith(release), `the sums come from ${sums.url}, not from ${release}`);
});

test("the bun stage verifies the file it downloaded", () => {
  // The file the checksum is checked against has to be the file the
  // archive was written to. A stage that verified some other file
  // would report OK for an archive nobody checked.
  const archive = extractDownloads(stageWithoutCase).find((d) => d.url.includes("${BUN_ASSET}"));
  assert.ok(archive?.target, "the archive download must write to a file");
  const verification = extractChecksumVerification(stageWithoutCase);
  assert.ok(verification, "the bun stage must verify the archive checksum");
  const verified = extractVerifiedFile(verification);
  assert.equal(verified, archive.target);
});

test("the bun stage reads the sums file it downloaded", () => {
  // And the checksum has to come out of the sums file that was
  // downloaded, not out of a file nobody fetched.
  const sums = extractDownloads(stageWithoutCase).find((d) => d.url.includes("SHASUMS256"));
  assert.ok(sums?.target, "the sums download must write to a file");
  const expected = extractAssignment(stageWithoutCase, "BUN_SHA");
  assert.ok(expected, "the bun stage must derive the expected checksum");
  assert.equal(extractGrepFile(expected), sums.target);
});

test("the bun stage looks up the checksum of the asset the case picked", () => {
  // The lookup has to select the asset's own line and nothing else:
  // a pattern that also matched a longer asset name, such as the
  // `-profile` build, would verify the archive against another
  // asset's checksum.
  const expected = extractAssignment(stageWithoutCase, "BUN_SHA");
  assert.ok(expected, "the bun stage must derive the expected checksum");
  const pattern = expected.match(/grep[^\n]*?"([^"]+)"/)?.[1];
  assert.ok(pattern, "the checksum lookup must grep a quoted pattern");
  assert.match(pattern, /\$\{BUN_ASSET\}/);
  // Unescaped, the pattern has to be the asset's file name and the
  // end-of-line anchor, with nothing else around it: a name of
  // another asset would slip in behind the variable, and a suffix
  // behind the anchor would name a file that is not there.
  const plain = pattern.replace(/\\(.)/g, "$1");
  assert.match(plain, /^[\^]?\s*\$\{BUN_ASSET\}\.zip\$$/);
});

test("the bun stage fails loudly when the release has no checksum for the asset", () => {
  // The lookup can come up empty: an asset the release does not list
  // has no checksum, and the build has to stop rather than verify
  // nothing. The guard has to exit, not just test: a stage that
  // tested the checksum and carried on would verify nothing and say
  // so.
  assert.match(stageWithoutCase, /test -n "\$\{BUN_SHA\}"/);
  // The exit has to hang off the failed test: `test ... || echo ... &&
  // exit 1` reads as `(test || echo) && exit 1`, which exits whether
  // the test passed or failed. Only a group after `||`, or a direct
  // exit, exits when the test fails.
  assert.match(stageWithoutCase, /test -n "\$\{BUN_SHA\}"[ \t]*\|\|[ \t]*(\(|exit[ \t]+1)/);
});
