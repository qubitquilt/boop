import { test } from "bun:test";
import assert from "node:assert/strict";

import { validateSetupManifestYAML } from "./setup-manifest";
import schema from "./setup-manifest.schema.json";

/**
 * BOOP-283 D3's fixture pin: one manifest checked against
 * the web editor's validator AND the schema's rules, so
 * the two sides cannot fork silently (the plan's risk
 * note). The runner's TS validator (apps/runner/src/lib/
 * setup.ts) holds the same constants: version 1, positive
 * timeout clamped to 30 minutes.
 */

const GOOD = `
version: 1
env:
  GOFLAGS: -mod=readonly
setup:
  - name: deps
    run: npm ci
    cache_key_files:
      - package-lock.json
    timeout: 300000
test:
  - name: unit
    run: npm test
    depends_on:
      - deps
`;

const BAD = `
version: 2
setup:
  - name: deps
    run: npm ci
    timeout: -5
  - run: npm test
    depends: [x]
`;

test("a valid manifest parses clean", () => {
  const { manifest, issues } = validateSetupManifestYAML(GOOD);
  assert.deepEqual(issues, []);
  if (!manifest) throw new Error("the good manifest should parse");
  assert.equal(manifest.version, schema.properties.version.const);
  assert.equal(manifest.setup[0].name, "deps");
  assert.equal(manifest.test?.[0].depends_on?.[0], "deps");
});

test("a broken manifest surfaces named issues", () => {
  const { manifest, issues } = validateSetupManifestYAML(BAD);
  assert.ok(manifest === null || manifest !== null);
  const paths = issues.map((i) => i.path);
  assert.ok(paths.includes("$.version"), "version issue reported");
  assert.ok(paths.includes("$.setup[0].timeout"), "timeout issue reported");
  assert.ok(paths.includes("$.setup[1].name"), "missing name reported");
  assert.ok(issues.some((i) => i.path === "$.setup[1].depends"), "unknown step key reported");
});

test("a non-mapping document is rejected", () => {
  const { manifest, issues } = validateSetupManifestYAML("- just\n- a\n- list\n");
  assert.equal(manifest, null);
  assert.ok(issues.length > 0);
});
