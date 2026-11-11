import { test } from "node:test";
import assert from "node:assert/strict";

import { mergeExpertOverrides } from "./expert-overrides.ts";
import type { ExpertFn } from "../types.ts";

const fn = (): ExpertFn => async () => ({ findings: [] });

test("mergeExpertOverrides: tenant entries seed the map and a caller function wins a collision", () => {
  const tenantOnly = fn();
  const tenantCollision = fn();
  const callerOnly = fn();
  const callerCollision = fn();
  const merged = mergeExpertOverrides(
    { "tenant-only": tenantOnly, both: tenantCollision },
    { "caller-only": callerOnly, both: callerCollision },
  );

  assert.equal(merged.overrides?.["tenant-only"], tenantOnly);
  assert.equal(merged.overrides?.["caller-only"], callerOnly);
  assert.equal(merged.overrides?.both, callerCollision);
  assert.deepEqual(merged.tenant, ["tenant-only", "both"]);
  assert.deepEqual(merged.callerEntries, ["caller-only", "both"]);
  assert.deepEqual(merged.callerNonFunctionEntries, []);
  assert.deepEqual(merged.callerShadowedByTenant, [], "the caller function is written, not shadowed");
});

test("mergeExpertOverrides: a non-function caller collision does not erase the tenant function", () => {
  for (const value of [undefined, null]) {
    const tenantFn = fn();
    const merged = mergeExpertOverrides({ both: tenantFn }, { both: value });

    assert.equal(merged.overrides?.both, tenantFn);
    assert.deepEqual(merged.callerEntries, [], "the filtered collision is not a caller entry");
    assert.deepEqual(merged.callerNonFunctionEntries, []);
    assert.deepEqual(merged.callerShadowedByTenant, ["both"], "the tenant value wins the non-function collision");
  }
});

test("mergeExpertOverrides: a caller-only non-function keeps its own key for catalog fallback or skip", () => {
  const callerFn = fn();
  const merged = mergeExpertOverrides(undefined, {
    "caller-skip": undefined,
    "caller-skip-null": null,
    "caller-fn": callerFn,
  });

  assert.ok(Object.prototype.hasOwnProperty.call(merged.overrides, "caller-skip"));
  assert.equal(merged.overrides?.["caller-skip"], undefined);
  assert.ok(Object.prototype.hasOwnProperty.call(merged.overrides, "caller-skip-null"));
  assert.equal(merged.overrides?.["caller-skip-null"], null);
  assert.equal(merged.overrides?.["caller-fn"], callerFn);
  assert.deepEqual(merged.callerEntries, ["caller-skip", "caller-skip-null", "caller-fn"]);
  assert.deepEqual(merged.callerNonFunctionEntries, ["caller-skip", "caller-skip-null"]);
  assert.deepEqual(merged.callerShadowedByTenant, []);
});

test("mergeExpertOverrides: caller-only __proto__ is an own key on a null-prototype map", () => {
  const callerFn = fn();
  const merged = mergeExpertOverrides(undefined, { ["__proto__"]: callerFn });

  assert.ok(Object.keys(merged.overrides || {}).includes("__proto__"));
  assert.ok(Object.prototype.hasOwnProperty.call(merged.overrides, "__proto__"));
  assert.equal(merged.overrides?.["__proto__"], callerFn);
  assert.equal(Object.getPrototypeOf(merged.overrides), null);
  assert.deepEqual(merged.callerEntries, ["__proto__"]);
  assert.deepEqual(merged.callerNonFunctionEntries, []);
});

test("mergeExpertOverrides: tenant-only __proto__ survives on a null-prototype map", () => {
  const tenantFn = fn();
  const merged = mergeExpertOverrides({ ["__proto__"]: tenantFn }, undefined);

  assert.ok(Object.keys(merged.overrides || {}).includes("__proto__"));
  assert.ok(Object.prototype.hasOwnProperty.call(merged.overrides, "__proto__"));
  assert.equal(merged.overrides?.["__proto__"], tenantFn);
  assert.equal(Object.getPrototypeOf(merged.overrides), null);
  assert.deepEqual(merged.tenant, ["__proto__"]);
});

test("mergeExpertOverrides: caller __proto__ function wins tenant collision on a null-prototype map", () => {
  const tenantFn = fn();
  const callerFn = fn();
  const merged = mergeExpertOverrides(
    { ["__proto__"]: tenantFn },
    { ["__proto__"]: callerFn },
  );

  assert.ok(Object.keys(merged.overrides || {}).includes("__proto__"));
  assert.ok(Object.prototype.hasOwnProperty.call(merged.overrides, "__proto__"));
  // Identity proves caller assignment replaced the tenant function, not just retained an own key.
  assert.equal(merged.overrides?.["__proto__"], callerFn);
  assert.notEqual(merged.overrides?.["__proto__"], tenantFn);
  assert.equal(Object.getPrototypeOf(merged.overrides), null);
  assert.deepEqual(merged.callerEntries, ["__proto__"]);
  assert.deepEqual(merged.callerNonFunctionEntries, []);
  assert.deepEqual(merged.callerShadowedByTenant, []);
});

test("mergeExpertOverrides: neither source keeps production's absent field", () => {
  const merged = mergeExpertOverrides(undefined, undefined);
  assert.equal(merged.overrides, undefined);
  assert.deepEqual(merged.tenant, []);
  assert.deepEqual(merged.callerEntries, []);
  assert.deepEqual(merged.callerNonFunctionEntries, []);
  assert.deepEqual(merged.callerShadowedByTenant, []);
});

test("mergeExpertOverrides: a tenant-only map survives unchanged", () => {
  const tenantFn = fn();
  const merged = mergeExpertOverrides({ "tenant-only": tenantFn }, undefined);
  assert.equal(merged.overrides?.["tenant-only"], tenantFn);
  assert.deepEqual(merged.tenant, ["tenant-only"]);
  assert.deepEqual(merged.callerEntries, []);
  assert.deepEqual(merged.callerNonFunctionEntries, []);
  assert.deepEqual(merged.callerShadowedByTenant, []);
});
