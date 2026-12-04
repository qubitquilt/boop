// Tests for the runner's bundle catalog (BOOP-1369) and its bound
// bundle menu (BOOP-1378).
//
// The registry is where the runner reads the catalog, so these
// tests pin what the runner can ask it: which bundles apply to a
// contract kind, which of those are mandatory, and what skills a
// bundle carries. The coverage test also pins the catalog-wide
// rule the generator enforces — every skill belongs to exactly one
// bundle — so a catalog edit that breaks it fails here too.
//
// The bound menu (BOOP-1378) is the receiver's resolved bundle set:
// the concern bundles the tenant's tier may dispatch. It narrows the
// menu the plan assigns from and the one a packet dispatches under,
// and it leaves the skill menu alone.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  BUNDLE_NAMES,
  BUNDLES,
  SKILL_NAMES,
  alwaysOnBundlesForContractKind,
  bundleSkills,
  bundlesForContractKind,
  configureResolvedBundles,
  configureResolvedSkills,
  dispatchCeiling,
  eligibleBundleCount,
  isDispatchable,
  resolvedBundleMenu,
  resolvedMenu,
} from "./registry.ts";

// The menu is module state (the registry binds it at boot). Every
// test unbinds it, so one test's menu must never reach the next.
afterEach(() => {
  configureResolvedBundles(null);
  configureResolvedSkills(null);
});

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

// --- BOOP-1378: the bound bundle menu ---------------------------------

// A packet set as the receiver sends it: the concern bundles the
// tenant's tier may dispatch, each with the skills it dispatches.
function packetSet(
  bundles: Array<{ name: string; eligible_skills?: string[] }>,
  quota = 3,
): string {
  return JSON.stringify({
    tenant_id: "acme",
    plan: "solo",
    quota,
    bundles,
    always_on: [],
  });
}

test("an unbound menu keeps the static catalog", () => {
  assert.equal(configureResolvedBundles(null), null);
  assert.equal(resolvedBundleMenu(), null);
  assert.deepEqual(bundlesForContractKind("docs"), ["documentation"]);
  assert.deepEqual(bundleSkills("failure"), [
    "error-categorization",
    "error-info-hygiene",
    "recovery-resilience",
    "silent-fallbacks",
    "threading-cancellation",
    "unhandled-failures",
  ]);
  // Every kind the catalog knows: the whole catalog is eligible.
  assert.equal(
    eligibleBundleCount(["api", "behavior", "data", "docs", "ops"]),
    BUNDLE_NAMES.length,
  );
});

test("the bound menu narrows the bundles a contract can be assigned", () => {
  const bound = configureResolvedBundles(
    packetSet([
      { name: "maintainability", eligible_skills: ["naming-clarity"] },
      { name: "documentation", eligible_skills: ["doc-accuracy"] },
    ]),
  );
  assert.ok(bound, "the packet set bound");
  assert.equal(bound.namedBundles, 2);
  assert.equal(bound.documentCeiling, 3);
  assert.equal(bound.plan, "solo");
  assert.deepEqual(resolvedBundleMenu(), ["documentation", "maintainability"]);

  // A bundle the resolved set does not include cannot be assigned.
  assert.deepEqual(bundlesForContractKind("api"), ["maintainability"]);
  assert.deepEqual(bundlesForContractKind("docs"), ["documentation"]);
  // The always-on subset follows the same filter: an always-on
  // bundle the tenant's tier excludes is not a bundle this run may
  // dispatch.
  assert.deepEqual(alwaysOnBundlesForContractKind("api"), ["maintainability"]);
  assert.deepEqual(alwaysOnBundlesForContractKind("docs"), ["documentation"]);
  assert.deepEqual(alwaysOnBundlesForContractKind("ops"), []);
});

test("a bundle outside the bound menu cannot be dispatched", () => {
  configureResolvedBundles(
    packetSet([{ name: "documentation", eligible_skills: ["doc-accuracy"] }]),
  );
  // The catalog has "failure"; the tenant's tier does not buy it.
  assert.deepEqual(bundleSkills("failure"), []);
  // The one the menu names still dispatches its skills.
  assert.deepEqual(bundleSkills("documentation"), ["doc-accuracy"]);
});

test("the binder reads the receiver's key names, not the ones it used to", () => {
  // BOOP-1378: the receiver sends `quota` for the ceiling and
  // `eligible_skills` for a bundle's runnable list — the same names
  // `ResolvedSkills` and `ConcernBundle` use, so one number has one
  // name on the wire. The binder reads those.
  //
  // A document in the old shape binds nothing: a half-read document
  // would leave the ceiling at zero and every bundle with an empty
  // skill list, which is a silent fallback to the static catalog
  // rather than an error.
  const stale = configureResolvedBundles(
    JSON.stringify({
      tenant_id: "acme",
      plan: "solo",
      packet_ceiling: 3,
      bundles: [{ name: "documentation", skills: ["doc-accuracy"] }],
    }),
  );
  assert.ok(stale, "the document parsed");
  assert.equal(stale.documentCeiling, 0, "the old ceiling key is not read");
  // The bundle IS named, so the menu binds it — but with no runnable
  // list, which is the boundary the list exists for.
  assert.deepEqual(bundleSkills("documentation"), []);
});

test("a bundle dispatches the skills the receiver left in it", () => {
  // BOOP-1378: the receiver trims each bundle to the skills the
  // tenant may run. The packet path must dispatch that list, not the
  // catalog's whole list — a tenant must not run a skill it may not
  // run.
  configureResolvedBundles(
    packetSet([{ name: "failure", eligible_skills: ["silent-fallbacks"] }]),
  );
  assert.deepEqual(bundleSkills("failure"), ["silent-fallbacks"]);
});

test("a bundle the receiver named without a skill list dispatches nothing", () => {
  // The skill list is a tenant boundary: a missing one is not read
  // as "the whole catalog".
  configureResolvedBundles(
    packetSet([{ name: "failure" }]),
  );
  assert.deepEqual(bundleSkills("failure"), []);
  // And a bundle with nothing to dispatch is not eligible.
  assert.equal(eligibleBundleCount(["api"]), 0);
});

test("a bundle the runner's catalog does not have cannot be dispatched", () => {
  configureResolvedBundles(packetSet([{ name: "retired-bundle", eligible_skills: [] }]));
  assert.deepEqual(bundleSkills("retired-bundle"), []);
  assert.deepEqual(bundlesForContractKind("api"), []);
  // A menu the catalog cannot honour at all is no eligible bundle.
  assert.equal(eligibleBundleCount(["api", "behavior", "data", "docs", "ops"]), 0);
});

test("the eligible count is kind-aware", () => {
  // A menu holding only the documentation bundle serves a docs
  // contract and nothing else. An api contract has no bundle to be
  // assigned, so the run takes the fallback.
  configureResolvedBundles(
    packetSet([{ name: "documentation", eligible_skills: ["doc-accuracy"] }]),
  );
  assert.equal(eligibleBundleCount(["docs"]), 1);
  assert.equal(eligibleBundleCount(["api"]), 0);
  assert.equal(eligibleBundleCount(["api", "docs"]), 1);
});

test("a corrupt packet set leaves the static catalog", () => {
  assert.equal(configureResolvedBundles("not json"), null);
  assert.equal(resolvedBundleMenu(), null);
  assert.deepEqual(bundlesForContractKind("docs"), ["documentation"]);
});

test("a document without a bundle list leaves the static catalog", () => {
  // A document that is not a packet set is not a packet set with an
  // empty menu: the run continues on the static catalog.
  assert.equal(configureResolvedBundles(JSON.stringify({ plan: "solo" })), null);
  assert.equal(resolvedBundleMenu(), null);
  assert.deepEqual(bundlesForContractKind("docs"), ["documentation"]);
});

test("binding the bundle menu does not disturb the skill menu", () => {
  configureResolvedSkills(
    JSON.stringify({ quota: 2, skills: [{ name: "naming-clarity" }] }),
  );
  const menu = resolvedMenu();
  const ceiling = dispatchCeiling();

  configureResolvedBundles(
    packetSet([{ name: "maintainability", eligible_skills: ["naming-clarity"] }], 8),
  );

  // The skill menu belongs to configureResolvedSkills: the packet
  // set's skills are the bundle set's, not the tenant's skill set.
  assert.deepEqual(resolvedMenu(), menu);
  assert.equal(dispatchCeiling(), ceiling);
  assert.equal(isDispatchable("naming-clarity"), true);
  assert.equal(isDispatchable("doc-accuracy"), false);
});

