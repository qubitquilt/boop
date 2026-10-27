/**
 * URL segments become page labels. A segment can carry anything the
 * URL carries, including a bare `%`, and `decodeURIComponent` throws
 * on that — inside generateMetadata that fails the route render
 * instead of degrading to a label. Decode defensively: an undecodable
 * segment renders as itself.
 */
export function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
