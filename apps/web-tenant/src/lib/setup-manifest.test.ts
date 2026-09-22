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

// js-yaml v5 pins: the runner's parseSetupYaml (apps/runner/src/
// lib/setup.ts) is a hand-rolled YAML *subset* — no anchors, no
// merge keys, no flow style, no block scalars. The editor parses
// with full-spec js-yaml, so these tests pin the v5 behaviors
// that keep the editor from passing text the runner will choke on.

test("v5 keeps merge keys literal so the unknown-key check rejects them", () => {
  // v4 expanded `<<` silently, so a merge-key step sailed through
  // editor validation and died in the runner's subset parser.
  // v5 leaves `<<` as a plain key, which the schema's unknown-key
  // check now catches — an editor-side rejection for text the
  // runner never supported.
  const { issues } = validateSetupManifestYAML(
    "version: 1\nbase: &b {timeout: 5}\nsetup:\n  - <<: *b\n    name: x\n    run: y\n",
  );
  assert.ok(
    issues.some((i) => i.path === "$.setup[0].<<"),
    "merge key reported as unknown step key",
  );
});

test("deeply nested flow collections hit js-yaml's maxDepth guard", () => {
  // v5's default maxDepth (100) turns a pathological nesting bomb
  // into a parse error, which surfaces as an issue rather than
  // hanging the editor.
  const { manifest, issues } = validateSetupManifestYAML(
    `version: 1\nsetup:\n  - name: ${"[".repeat(200)}x${"]".repeat(200)}\n`,
  );
  assert.equal(manifest, null);
  assert.ok(issues.some((i) => i.message.includes("YAML parse error")), "depth bomb reported as parse error");
});

test("plain anchors still parse (pre-existing runner gap, unchanged)", () => {
  // Full-spec js-yaml resolves anchors; the runner's subset parser
  // does not. This gap predates the v5 bump (v4 behaved the same)
  // and is pinned here so a future editor-side anchor ban is a
  // deliberate change, not an accident.
  const { manifest, issues } = validateSetupManifestYAML(
    "version: 1\nenv: &e {A: 1}\nsetup: []\n",
  );
  assert.deepEqual(issues, []);
  if (!manifest) throw new Error("anchor manifest should parse");
  assert.deepEqual(manifest.env, { A: 1 });
});
