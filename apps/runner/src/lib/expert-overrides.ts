import type { ExpertFn, ExpertOverrideValue } from "../types.ts";

// callerEntries are merged caller names; callerNonFunctionEntries are the
// caller-only non-function keys kept in the map; callerShadowedByTenant
// are non-function collisions kept as tenant functions.
export type ExpertOverridesMerge = {
  // Present maps have a null prototype so special names remain own keys.
  overrides: Record<string, ExpertOverrideValue> | undefined;
  tenant: string[];
  callerEntries: string[];
  callerNonFunctionEntries: string[];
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
      callerNonFunctionEntries: [],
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
  const callerNonFunctionEntries: string[] = [];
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
      callerNonFunctionEntries.push(name);
    }
  }
  return {
    overrides,
    tenant: tenantNames,
    callerEntries,
    callerNonFunctionEntries,
    callerShadowedByTenant,
  };
}
