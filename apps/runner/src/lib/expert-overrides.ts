import type { ExpertFn, ExpertOverrideValue } from "../types.ts";

// Override map plus diagnostic partitions.
// callerEntries: caller names represented in the map.
// callerNonFunctionWritten: caller-only non-function keys kept in the map.
// callerShadowedByTenant: non-function caller collisions not written
// because the tenant function won.
export type ExpertOverridesMerge = {
  // Present maps have a null prototype so special names remain own keys.
  overrides: Record<string, ExpertOverrideValue> | undefined;
  tenant: string[];
  callerEntries: string[];
  callerNonFunctionWritten: string[];
  callerShadowedByTenant: string[];
};

// mergeExpertOverrides combines the tenant custom lenses with the
// caller-supplied override seam. Tenant entries seed the map; a caller
// function wins a same-named collision. A caller non-function never
// erases a tenant function, but caller-only non-function keys remain
// own keys so runExperts validation preserves the ExpertOverrideValue fallback.
export function mergeExpertOverrides(
  tenant: Record<string, ExpertFn> | undefined,
  caller: Record<string, ExpertOverrideValue> | undefined,
): ExpertOverridesMerge {
  const tenantMap = tenant ?? {};
  const callerMap = caller ?? {};
  const tenantNames = Object.keys(tenantMap);
  const callerNames = Object.keys(callerMap);
  if (tenantNames.length === 0 && callerNames.length === 0) {
    return {
      overrides: undefined,
      tenant: [],
      callerEntries: [],
      callerNonFunctionWritten: [],
      callerShadowedByTenant: [],
    };
  }

  // Null-prototype map: assigning "__proto__" must create an own key,
  // not mutate the prototype and silently drop the caller override.
  const overrides: Record<string, ExpertOverrideValue> = Object.assign(
    Object.create(null) as Record<string, ExpertOverrideValue>,
    tenantMap,
  );
  const callerEntries: string[] = [];
  const callerNonFunctionWritten: string[] = [];
  const callerShadowedByTenant = callerNames.filter((name) =>
    Object.prototype.hasOwnProperty.call(tenantMap, name) &&
    typeof callerMap[name] !== "function",
  );
  for (const [name, value] of Object.entries(callerMap)) {
    const tenantHasName = Object.prototype.hasOwnProperty.call(tenantMap, name);
    if (typeof value === "function") {
      overrides[name] = value;
      callerEntries.push(name);
      continue;
    }
    if (!tenantHasName) {
      overrides[name] = value;
      callerEntries.push(name);
      callerNonFunctionWritten.push(name);
    }
  }
  return {
    overrides,
    tenant: tenantNames,
    callerEntries,
    callerNonFunctionWritten,
    callerShadowedByTenant,
  };
}
