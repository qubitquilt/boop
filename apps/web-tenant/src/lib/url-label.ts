/**
 * Decode one URL path segment for display or for building an API path.
 *
 * A segment can carry anything the URL carries, including a bare `%`,
 * and `decodeURIComponent` throws on that. In a server component that
 * throw takes the route down; here an undecodable segment renders as
 * itself, and the request that follows it 404s like any other unknown
 * id.
 */
export function decodeUrlSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
