import type { ExpertFn } from "../types.ts";

// Values are deliberately looser than Deps.expertOverrides: a caller
// can pass an own key with no function, and runExperts treats that as
// a per-expert skip rather than an unknown name.
export type ExpertOverrideValue = ExpertFn | null | undefined;

export type ExpertOverridesMerge = {
  overrides: Record<string, ExpertOverrideValue> | undefined;
  tenant: string[];
  caller: string[];
  collisions: string[];
};

// mergeExpertOverrides combines the tenant custom lenses with the
// caller-supplied override seam. Tenant entries seed the map; a caller
// function wins a same-named collision. A caller non-function never
// erases a tenant function, but a caller-only non-function key is kept
// as an own key so runExperts validation passes and the lookup skips
// just that expert.
export function mergeExpertOverrides(
  tenant: Record<string, ExpertFn> | undefined,
  caller: Record<string, ExpertOverrideValue> | undefined,
): ExpertOverridesMerge {
  const tenantMap = tenant ?? {};
  const callerMap = caller ?? {};
  const tenantNames = Object.keys(tenantMap);
  const callerNames = Object.keys(callerMap);
  if (tenantNames.length === 0 && callerNames.length === 0) {
    return { overrides: undefined, tenant: [], caller: [], collisions: [] };
  }

  const overrides: Record<string, ExpertOverrideValue> = { ...tenantMap };
  const appliedCaller: string[] = [];
  const collisions: string[] = [];
  for (const [name, value] of Object.entries(callerMap)) {
    const tenantHasName = Object.prototype.hasOwnProperty.call(tenantMap, name);
    if (typeof value === "function") {
      if (tenantHasName) collisions.push(name);
      overrides[name] = value;
      appliedCaller.push(name);
      continue;
    }
    if (!tenantHasName) {
      overrides[name] = value;
      appliedCaller.push(name);
    }
  }
  return { overrides, tenant: tenantNames, caller: appliedCaller, collisions };
}
