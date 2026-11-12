// Small string strips that do not backtrack.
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
