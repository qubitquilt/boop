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
  extractStageBody,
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

test("the runner Dockerfile parses", () => {
  const dockerfile = readRunnerDockerfile();
  assert.match(dockerfile, /^FROM .+ AS bun$/m);
  assert.match(dockerfile, /^FROM .+ AS node$/m);
});
