// Tests for the Dockerfile stage parsing (scripts/dockerfile-stage.ts).
//
// The helper is what the node and bun asset tests stand on, so it
// gets its own pins: a stage that is renamed or reshaped must fail
// the parsing loudly rather than hand a test an empty match it
// would read as a pass.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  extractArchitectureCase,
  extractAssignment,
  extractChecksumVerification,
  extractDownloadUrls,
  extractStageBody,
  parseStage,
  readRunnerDockerfile,
  unfoldContinuations,
  withoutArchitectureCase,
} from "./dockerfile-stage.ts";

const DOCKERFILE = `FROM scratch AS first
ARG TARGETARCH
RUN set -eux; \\
    case "\${TARGETARCH:-arm64}" in \\
      arm64) ASSET="asset-arm64" ;; \\
      amd64) ASSET="asset-amd64" ;; \\
      *) echo "unsupported" >&2; exit 1 ;; \\
    esac; \\
    curl -fsSL "https://example.invalid/\${ASSET}.zip" -o /tmp/a.zip
FROM scratch AS second
RUN echo second
`;

// A stage that downloads, verifies and unpacks the way the bun and
// node stages do, with the checksum derived from the asset.
const VERIFYING = `RUN set -eux; \\
    curl -fsSL "https://example.invalid/\${ASSET}.zip" -o /tmp/a.zip; \\
    SHA="\$(grep -m1 " \${ASSET}\\.zip\$" /tmp/SHASUMS256.txt | cut -d" " -f1)"; \\
    echo "\${SHA}  /tmp/a.zip" | sha256sum -c -; \\
    mkdir -p /out
`;

test("a stage body stops at the next FROM", () => {
  const body = extractStageBody(DOCKERFILE, "first");
  assert.match(body, /ASSET="asset-amd64"/);
  assert.doesNotMatch(body, /echo second/);
});

test("a missing stage fails loudly", () => {
  assert.throws(() => extractStageBody(DOCKERFILE, "nope"), /the nope image stage must exist/);
});

test("a stage name is matched literally, not as a regex", () => {
  // `fir.t` is a valid regex that matches "first"; escaped, it must
  // not select a stage nobody asked for.
  assert.throws(() => extractStageBody(DOCKERFILE, "fir.t"), /the fir\.t image stage must exist/);
});

test("continuations are unfolded, CRLF included", () => {
  assert.equal(unfoldContinuations("RUN a; \\\n    b"), "RUN a; \n    b");
  assert.equal(unfoldContinuations("RUN a; \\\r\n    b"), "RUN a; \n    b");
});

test("the architecture case block is extracted whole", () => {
  const body = extractStageBody(DOCKERFILE, "first");
  const architectureCase = extractArchitectureCase(body);
  assert.match(architectureCase, /^case /);
  assert.match(architectureCase, /esac;$/);
  assert.match(architectureCase, /amd64\) ASSET="asset-amd64"/);
});

test("a stage without a case block fails loudly", () => {
  assert.throws(() => extractArchitectureCase("RUN echo nothing"), /must map Docker architectures/);
});

test("removing the case block leaves the consumer", () => {
  const body = extractStageBody(DOCKERFILE, "first");
  const consumer = withoutArchitectureCase(body, extractArchitectureCase(body));
  assert.match(consumer, /\$\{ASSET\}/);
  assert.doesNotMatch(consumer, /ASSET="asset-amd64"/);
});

test("a parsed stage carries the body, the case and the consumer", () => {
  const parsed = parseStage(DOCKERFILE, "first");
  assert.match(parsed.body, /ASSET="asset-amd64"/);
  assert.match(parsed.architectureCase, /^case /);
  assert.match(parsed.consumer, /\$\{ASSET\}/);
  assert.doesNotMatch(parsed.consumer, /ASSET="asset-amd64"/);
});

test("the runner Dockerfile parses", () => {
  const dockerfile = readRunnerDockerfile();
  assert.match(dockerfile, /^FROM .+ AS bun$/m);
  assert.match(dockerfile, /^FROM .+ AS node$/m);
});

test("the download URL is the quoted URL of the curl command", () => {
  const body = extractStageBody(DOCKERFILE, "first");
  assert.deepEqual(extractDownloadUrls(body), ["https://example.invalid/${ASSET}.zip"]);
});

test("the download URL is found when the command is wrapped", () => {
  const wrapped = 'RUN curl -fsSL \\\n    "https://example.invalid/${ASSET}.zip" \\\n    -o /tmp/a.zip; \\\n    echo done\n';
  assert.deepEqual(extractDownloadUrls(wrapped), ["https://example.invalid/${ASSET}.zip"]);
});

test("a hard-coded URL with the variable elsewhere is not the asset URL", () => {
  const hardCoded = 'RUN curl -fsSL "https://example.invalid/fixed.zip" -o "/tmp/${ASSET}.zip"; \\\n    echo done\n';
  assert.deepEqual(extractDownloadUrls(hardCoded), ["https://example.invalid/fixed.zip"]);
});

test("every download URL is listed, in any order", () => {
  // A stage that downloads an archive and a checksum file has two
  // URLs, and which one comes first is not a property worth
  // pinning.
  const two = 'RUN curl -fsSL "https://example.invalid/${ASSET}.zip" -o /tmp/a.zip; \\\n    curl -fsSL "https://example.invalid/SHASUMS256.txt" -o /tmp/sums.txt; \\\n    echo done\n';
  assert.deepEqual(extractDownloadUrls(two), [
    "https://example.invalid/${ASSET}.zip",
    "https://example.invalid/SHASUMS256.txt",
  ]);
  const reversed = 'RUN curl -fsSL "https://example.invalid/SHASUMS256.txt" -o /tmp/sums.txt; \\\n    curl -fsSL "https://example.invalid/${ASSET}.zip" -o /tmp/a.zip; \\\n    echo done\n';
  assert.deepEqual(extractDownloadUrls(reversed), [
    "https://example.invalid/SHASUMS256.txt",
    "https://example.invalid/${ASSET}.zip",
  ]);
});

test("the checksum verification is the statement that runs sha256sum", () => {
  const verification = extractChecksumVerification(VERIFYING);
  assert.ok(verification);
  assert.match(verification, /sha256sum -c -/);
  assert.match(verification, /\$\{SHA\}/);
});

test("the checksum verification is found when the command is wrapped", () => {
  const wrapped = 'RUN echo "${SHA}  /tmp/a.zip" \\\n    | sha256sum -c -; \\\n    echo done\n';
  const verification = extractChecksumVerification(wrapped);
  assert.ok(verification);
  assert.match(verification, /\$\{SHA\}/);
});

test("the checksum verification does not sweep across statements", () => {
  // The result is the command, not the run of commands before it:
  // a sweep would carry the earlier statement into the answer.
  const two = 'RUN echo "one"; \\\n    echo "${SHA}  /tmp/a.zip" | sha256sum -c -; \\\n    echo "two"\n';
  const verification = extractChecksumVerification(two);
  assert.ok(verification);
  assert.doesNotMatch(verification, /one/);
  assert.match(verification, /\$\{SHA\}/);
});

test("an assignment is the statement that sets the variable", () => {
  const value = extractAssignment(VERIFYING, "SHA");
  assert.ok(value);
  assert.match(value, /\$\{ASSET\}/);
  assert.doesNotMatch(value, /sha256sum/);
});

test("an assignment does not sweep across statements", () => {
  const two = 'RUN echo "one"; \\\n    SHA="$(grep thing /tmp/sums.txt)"; \\\n    echo "two"\n';
  const value = extractAssignment(two, "SHA");
  assert.ok(value);
  assert.doesNotMatch(value, /one/);
  assert.match(value, /SHA="\$\(grep thing/);
});

test("a variable name is matched literally, not as a regex", () => {
  // `SH.` is a valid regex that matches `SHA`; escaped, it must not.
  assert.equal(extractAssignment(VERIFYING, "SH."), undefined);
});

test("a missing assignment is undefined", () => {
  assert.equal(extractAssignment(VERIFYING, "NOPE"), undefined);
});
