import { decodeUrlSegment } from "@boop/ui/lib/url";

/** The canonical page label for a tracked pull request. */
export function pullRequestPageLabel(owner: string, repo: string, number: string | number): string {
  return `${decodeUrlSegment(owner)}/${decodeUrlSegment(repo)}#${number}`;
}
