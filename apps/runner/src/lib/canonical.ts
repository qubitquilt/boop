// #1003: canonical JSON.
//
// The freeze manifests are content-addressed: the SHA-256 of their bytes
// is the digest the receiver stores and the runner verifies after reading
// the object back. A manifest whose key order or whitespace depends on
// object insertion order would hash differently for the same inputs, so
// every manifest is serialized through this function: object keys sorted
// recursively, no insignificant whitespace.

import { compareCodeUnit } from "./strings.ts";

/** canonicalJson serializes a JSON value with recursively sorted keys. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortValue(item));
  }
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    // A null-prototype bag keeps an own `__proto__` key an own data
    // property. Assigning it on `{}` would invoke the inherited setter and
    // drop the key, so two inputs that differ only in `__proto__` would
    // serialize identically and share a digest.
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(source).sort(compareCodeUnit)) {
      const item = source[key];
      // undefined is not representable in JSON; dropping it keeps the
      // serialization stable whether a caller passed an absent field or
      // an explicit undefined.
      if (item !== undefined) out[key] = sortValue(item);
    }
    return out;
  }
  return value;
}
