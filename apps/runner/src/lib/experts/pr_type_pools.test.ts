// BOOP-292d tests: the pr_type_experts binding. The static
// PR_TYPE_DEFAULT_POOLS map is the fallback; a bound
// BOOP_PR_TYPE_EXPERTS_JSON document overrides it per PR type.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PR_TYPE_DEFAULT_POOLS,
  configurePRTypeExperts,
  defaultRankedForType,
} from "./pr_type_pools.ts";

test("pr_type pools: static map applies when no env is bound (BOOP-292d)", () => {
  configurePRTypeExperts("");
  assert.deepEqual(defaultRankedForType("bug-fix"), PR_TYPE_DEFAULT_POOLS["bug-fix"]);
  // Unknown types fall back to the static `unknown` pool.
  assert.deepEqual(defaultRankedForType("nope"), PR_TYPE_DEFAULT_POOLS["unknown"]);
});

test("pr_type pools: a bound document overrides the static map (BOOP-292d)", () => {
  const bound = configurePRTypeExperts(
    JSON.stringify({ "bug-fix": ["custom-skill", "other-skill"] }),
  );
  assert.deepEqual(bound, { prTypeCount: 1 });
  assert.deepEqual(defaultRankedForType("bug-fix"), ["custom-skill", "other-skill"]);
  // A type absent from the bound document falls back to the bound
  // `unknown` pool when present, else the static `unknown` pool.
  assert.deepEqual(defaultRankedForType("feature"), PR_TYPE_DEFAULT_POOLS["unknown"]);

  const withUnknown = configurePRTypeExperts(
    JSON.stringify({ "bug-fix": ["a"], unknown: ["fallback"] }),
  );
  assert.deepEqual(withUnknown, { prTypeCount: 2 });
  assert.deepEqual(defaultRankedForType("feature"), ["fallback"]);

  // Unbinding restores the static map.
  configurePRTypeExperts("");
  assert.deepEqual(defaultRankedForType("bug-fix"), PR_TYPE_DEFAULT_POOLS["bug-fix"]);
});

test("pr_type pools: a corrupt document is ignored (BOOP-292d)", () => {
  configurePRTypeExperts("");
  assert.equal(configurePRTypeExperts("{not json"), null);
  assert.equal(configurePRTypeExperts("[]"), null);
  assert.equal(configurePRTypeExperts("42"), null);
  // The static map stays armed after a bad document.
  assert.deepEqual(defaultRankedForType("bug-fix"), PR_TYPE_DEFAULT_POOLS["bug-fix"]);
});
