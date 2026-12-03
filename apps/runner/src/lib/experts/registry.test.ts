// Tests for the runner's bundle catalog (BOOP-1369).
//
// The registry is where the runner reads the catalog, so these
// tests pin what the runner can ask it: which bundles apply to a
// contract kind, which of those are mandatory, and what skills a
// bundle carries. The coverage test also pins the catalog-wide
// rule the generator enforces — every skill belongs to exactly one
// bundle — so a catalog edit that breaks it fails here too.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BUNDLE_NAMES,
  BUNDLES,
  SKILL_NAMES,
  alwaysOnBundlesForContractKind,
  bundleSkills,
  bundlesForContractKind,
} from "./registry.ts";

test("every catalog skill belongs to exactly one bundle", () => {
  const owners = new Map<string, string[]>();
  for (const name of BUNDLE_NAMES) {
    for (const skill of bundleSkills(name)) {
      owners.set(skill, [...(owners.get(skill) ?? []), name]);
    }
  }
  for (const skill of SKILL_NAMES) {
    const bundles = owners.get(skill) ?? [];
    assert.equal(
      bundles.length,
      1,
      `the skill ${skill} belongs to ${bundles.length} bundles, want exactly one`,
    );
  }
  for (const [skill, bundles] of owners) {
    assert.ok(
      SKILL_NAMES.includes(skill),
      `a bundle carries the unknown skill ${skill}`,
    );
    assert.equal(bundles.length, 1);
  }
});

test("bundlesForContractKind returns the bundles that apply to a kind", () => {
  const applied = bundlesForContractKind("docs");
  assert.deepEqual(applied, ["documentation"]);
  assert.deepEqual(bundlesForContractKind("mystery"), []);
});

test("alwaysOnBundlesForContractKind returns the mandatory subset", () => {
  for (const kind of ["api", "behavior", "data", "docs", "ops", "mystery"]) {
    const applied = bundlesForContractKind(kind);
    const mandatory = alwaysOnBundlesForContractKind(kind);
    for (const name of mandatory) {
      assert.ok(applied.includes(name), `${name} is not a bundle for ${kind}`);
      assert.equal(BUNDLES[name]?.alwaysOn, true);
    }
    assert.ok(
      mandatory.length <= applied.length,
      `the always-on bundles for ${kind} are not a subset of the applied ones`,
    );
  }
});

test("bundleSkills returns the bundle's skills, and nothing for an unknown bundle", () => {
  assert.deepEqual(bundleSkills("documentation"), ["doc-accuracy"]);
  assert.deepEqual(bundleSkills("mystery"), []);
});
