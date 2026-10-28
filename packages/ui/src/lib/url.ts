/**
 * Decode one URL path segment for display or to build a scoped API path.
 *
 * A segment can contain an invalid escape (for example a bare `%`), and
 * `decodeURIComponent` throws on that. Fall back to the input so an
 * invalid identifier fails as an ordinary not-found lookup instead of
 * taking down a route while it is rendering a label.
 */
export function decodeUrlSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
