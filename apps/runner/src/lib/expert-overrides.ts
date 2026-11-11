import type { ExpertFn } from "../types.ts";

// The deps contract permits non-functions because caller-only own keys
// pass runExperts validation. At lookup, `||` falls through to the
// catalog expert when one exists, otherwise runExperts skips that name.
export type ExpertOverrideValue = ExpertFn | null | undefined;

export type ExpertOverridesMerge = {
  overrides: Record<string, ExpertOverrideValue> | undefined;
  tenant: string[];
  callerApplied: string[];
  collisions: string[];
};

// mergeExpertOverrides combines the tenant custom lenses with the
// caller-supplied override seam. Tenant entries seed the map; a caller
// function wins a same-named collision. A caller non-function never
// erases a tenant function, but a caller-only non-function key is kept
// as an own key so runExperts validation passes and lookup preserves the
// old fallback: use a catalog expert when one exists, otherwise skip.
export function mergeExpertOverrides(
  tenant: Record<string, ExpertFn> | undefined,
  caller: Record<string, ExpertOverrideValue> | undefined,
): ExpertOverridesMerge {
  const tenantMap = tenant ?? {};
  const callerMap = caller ?? {};
  const tenantNames = Object.keys(tenantMap);
  const callerNames = Object.keys(callerMap);
  if (tenantNames.length === 0 && callerNames.length === 0) {
    return { overrides: undefined, tenant: [], callerApplied: [], collisions: [] };
  }

  const overrides: Record<string, ExpertOverrideValue> = { ...tenantMap };
  const appliedCaller: string[] = [];
  const collisions = callerNames.filter((name) =>
    Object.prototype.hasOwnProperty.call(tenantMap, name),
  );
  for (const [name, value] of Object.entries(callerMap)) {
    const tenantHasName = Object.prototype.hasOwnProperty.call(tenantMap, name);
    if (typeof value === "function") {
      overrides[name] = value;
      appliedCaller.push(name);
      continue;
    }
    if (!tenantHasName) {
      overrides[name] = value;
      appliedCaller.push(name);
    }
  }
  return { overrides, tenant: tenantNames, callerApplied: appliedCaller, collisions };
}
