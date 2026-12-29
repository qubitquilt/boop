import type { KnowledgeEntry, PlanItem } from "@boop/api-client/tenant";

/**
 * Pull requests linked to a theme (#1065).
 *
 * Only attributed sources count: a `pr_ref` on a knowledge entry (which
 * always carries its run) and a `pr_url` on a plan item whose theme is
 * this one. Nothing here guesses a PR from a title or an entry body.
 */

export type ThemePR = {
  key: string;
  label: string;
  href: string | null;
};

const PR_REF = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;

/** A `owner/repo#number` reference becomes a GitHub pull request URL. */
export function prRefHref(prRef: string): string | null {
  const match = PR_REF.exec(prRef.trim());
  if (!match) return null;
  const [, owner, repo, number] = match;
  return `https://github.com/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/pull/${number}`;
}

/** Accept only explicit GitHub pull request URLs as external links. */
export function planPrHref(prUrl: string): string | null {
  const raw = prUrl.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") {
      return null;
    }
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (
      parts.length < 4 ||
      parts[2] !== "pull" ||
      !/^\d+$/.test(parts[3] ?? "")
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function collectThemePRs(
  entries: readonly KnowledgeEntry[],
  planItems: readonly PlanItem[],
): ThemePR[] {
  // Both sources normalize to the resolved href before deduping: an
  // entry's "owner/repo#77" and a plan item's
  // "https://github.com/owner/repo/pull/77" are the same PR.
  const byKey = new Map<string, ThemePR>();
  for (const entry of entries) {
    const ref = entry.pr_ref?.trim();
    if (!ref) continue;
    const href = prRefHref(ref);
    const key = href ?? ref;
    if (!byKey.has(key)) byKey.set(key, { key, label: ref, href });
  }
  for (const item of planItems) {
    const url = item.pr_url?.trim();
    if (!url) continue;
    const href = planPrHref(url);
    const label = item.pr_number ? `PR #${item.pr_number}` : url;
    const key = href ?? url;
    if (!byKey.has(key)) byKey.set(key, { key, label, href });
  }
  return [...byKey.values()];
}
