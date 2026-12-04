// Tests for the concern-bundle catalog (BOOP-1369).
//
// The catalog's rules are hard errors, not warnings: a bundle that
// mixes question kinds, a skill that belongs to no bundle or to
// two, a bundle that names a skill the catalog does not have, and
// a contract kind outside the vocabulary are all rejected. These
// tests pin each rejection, because a catalog that quietly breaks
// one of them is how a concern bundle stops meaning anything.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildBundles,
  NOT_APPLICABLE_BUNDLE,
  parseBundleCatalog,
  renderBundleIndex,
  renderBundleSeed,
} from "./bundle_catalog.ts";

const CATALOG = `
contract_kinds:
  - api
  - behavior
bundles:
  - name: failure
    question_kind: failure
    description: What can fail here?
    contract_kinds:
      - api
    always_on: false
    skills:
      - silent-fallbacks
`;

const SKILLS = [
  { name: "silent-fallbacks", questionKind: "failure" },
  { name: "unhandled-failures", questionKind: "failure" },
];

test("a bundle that mixes question kinds is rejected", () => {
  const catalog = parseBundleCatalog(CATALOG);
  assert.throws(
    () =>
      buildBundles(
        [{ name: "silent-fallbacks", questionKind: "verification" }],
        catalog,
      ),
    /mixes question kinds/,
  );
});

test("a skill that belongs to no bundle is rejected", () => {
  const catalog = parseBundleCatalog(CATALOG);
  assert.throws(() => buildBundles(SKILLS, catalog), /belongs to no bundle/);
});

test("a skill that belongs to two bundles is rejected", () => {
  const catalog = parseBundleCatalog(`
contract_kinds:
  - api
bundles:
  - name: failure
    question_kind: failure
    description: What can fail here?
    contract_kinds:
      - api
    always_on: false
    skills:
      - silent-fallbacks
  - name: failure-again
    question_kind: failure
    description: The same concern, twice.
    contract_kinds:
      - api
    always_on: false
    skills:
      - silent-fallbacks
`);
  assert.throws(() => buildBundles(SKILLS, catalog), /belongs to two bundles/);
});

test("a bundle that names a skill the catalog does not have is rejected", () => {
  const catalog = parseBundleCatalog(CATALOG);
  assert.throws(
    () => buildBundles([{ name: "ghost", questionKind: "failure" }], catalog),
    /not in the catalog/,
  );
});

test("a skill without a question kind is rejected", () => {
  const catalog = parseBundleCatalog(CATALOG);
  assert.throws(
    () => buildBundles([{ name: "silent-fallbacks", questionKind: "" }], catalog),
    /no question kind/,
  );
});

test("a contract kind outside the vocabulary is rejected", () => {
  assert.throws(
    () =>
      parseBundleCatalog(`
contract_kinds:
  - api
bundles:
  - name: failure
    question_kind: failure
    description: What can fail here?
    contract_kinds:
      - mystery
    always_on: false
    skills:
      - silent-fallbacks
`),
    /outside the vocabulary/,
  );
});

test("a catalog file with a missing field is rejected", () => {
  assert.throws(
    () =>
      parseBundleCatalog(`
contract_kinds:
  - api
bundles:
  - name: failure
    description: What can fail here?
    contract_kinds:
      - api
    always_on: false
    skills:
      - silent-fallbacks
`),
    /question_kind/,
  );
});

test("a catalog file with a duplicate bundle name is rejected", () => {
  assert.throws(
    () =>
      parseBundleCatalog(`
contract_kinds:
  - api
bundles:
  - name: failure
    question_kind: failure
    description: One.
    contract_kinds:
      - api
    always_on: false
    skills:
      - silent-fallbacks
  - name: failure
    question_kind: failure
    description: Two.
    contract_kinds:
      - api
    always_on: false
    skills:
      - unhandled-failures
`),
    /duplicate bundle/,
  );
});

test("a bundle that takes the not-applicable option's name is rejected", () => {
  // The assignment offers the not-applicable option in the same
  // criteria map as the bundle names, so a bundle with that name
  // would shadow the option and read as the not-applicable outcome.
  // The catalog refuses the name where the bundle is defined.
  assert.throws(
    () =>
      parseBundleCatalog(`
contract_kinds:
  - api
bundles:
  - name: ${NOT_APPLICABLE_BUNDLE}
    question_kind: failure
    description: A name the assignment reserves.
    contract_kinds:
      - api
    always_on: false
    skills:
      - silent-fallbacks
`),
    /reserved/,
  );
});

test("a valid catalog builds the bundles in a stable order", () => {
  const catalog = parseBundleCatalog(`
contract_kinds:
  - api
  - behavior
bundles:
  - name: verification
    question_kind: verification
    description: Is it proved?
    contract_kinds:
      - api
    always_on: false
    skills:
      - assertion-intent
  - name: failure
    question_kind: failure
    description: What can fail here?
    contract_kinds:
      - api
    always_on: true
    skills:
      - silent-fallbacks
      - unhandled-failures
`);
  const bundles = buildBundles(
    [
      { name: "silent-fallbacks", questionKind: "failure" },
      { name: "unhandled-failures", questionKind: "failure" },
      { name: "assertion-intent", questionKind: "verification" },
    ],
    catalog,
  );
  assert.deepEqual(
    bundles.map((b) => b.name),
    ["failure", "verification"],
  );
  assert.deepEqual(bundles[0]?.skills, ["silent-fallbacks", "unhandled-failures"]);
  assert.equal(bundles[0]?.alwaysOn, true);
  assert.equal(bundles[1]?.alwaysOn, false);
});

test("the rendered index and the rendered seed carry the same bundles", () => {
  const catalog = parseBundleCatalog(CATALOG);
  const bundles = buildBundles(
    [{ name: "silent-fallbacks", questionKind: "failure" }],
    catalog,
  );
  const index = renderBundleIndex(catalog.contractKinds, bundles);
  assert.match(index, /export const BUNDLE_INDEX: BundleIndexEntry\[\] = \[/);
  assert.match(index, /name: "failure"/);
  assert.match(index, /questionKind: "failure"/);
  assert.match(index, /alwaysOn: false/);

  const seed = JSON.parse(renderBundleSeed(bundles)) as {
    bundles: Array<{ name: string; question_kind: string; always_on: boolean }>;
  };
  assert.equal(seed.bundles.length, 1);
  assert.equal(seed.bundles[0]?.name, "failure");
  assert.equal(seed.bundles[0]?.question_kind, "failure");
  assert.equal(seed.bundles[0]?.always_on, false);
});

test("the rendered index carries the contract-kind vocabulary as a type", () => {
  // The runner's code needs the closed vocabulary as a TYPE (a
  // contract card names one kind). The index carries the catalog's
  // own list and derives the union from it, so the type cannot drift
  // away from the vocabulary the bundles declare.
  const catalog = parseBundleCatalog(CATALOG);
  const bundles = buildBundles(
    [{ name: "silent-fallbacks", questionKind: "failure" }],
    catalog,
  );
  const index = renderBundleIndex(catalog.contractKinds, bundles);
  assert.match(index, /export const CONTRACT_KINDS = \["api", "behavior"\] as const;/);
  assert.match(
    index,
    /export type ContractKind = \(typeof CONTRACT_KINDS\)\[number\];/,
  );
  assert.match(index, /contractKinds: ContractKind\[\];/);
});
