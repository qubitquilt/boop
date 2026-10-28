/**
 * The reports card's "N buckets in range" subtitle. Extracted from the
 * page so the singular and plural branches are both testable — the
 * e2e fixture only ever produces one bucket.
 */
export function bucketLabel(count: number): string {
  return `${count} ${count === 1 ? "bucket" : "buckets"} in range`;
}
