// Small string helpers that do not backtrack.
//
// A regex such as `/+$/` or `[ \t]+$` is quadratic on a long run of
// the stripped character followed by a non-match: the engine retries
// the quantifier from every start offset. These scan from one end once.

/** Remove every trailing character drawn from `chars`. */
export function stripTrailingChars(value: string, chars: string): string {
  let end = value.length;
  while (end > 0 && chars.includes(value[end - 1]!)) end -= 1;
  return value.slice(0, end);
}

/** Remove every leading character drawn from `chars`. */
export function stripLeadingChars(value: string, chars: string): string {
  let start = 0;
  while (start < value.length && chars.includes(value[start]!)) start += 1;
  return value.slice(start);
}

/**
 * compareCodeUnit is Array#sort's default string order (UTF-16 code
 * units), named. It exists so a comparator that must not become
 * localeCompare reads as a deliberate choice: locale-aware order
 * changes canonical JSON, digests and prompt text for case, accents
 * and punctuation.
 */
export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
