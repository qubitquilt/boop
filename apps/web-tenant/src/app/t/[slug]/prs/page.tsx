import { serverGet } from "@/lib/server-api";
import { tenantServerError } from "@/lib/action-error";
import type { PRsResponse } from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { PrsView } from "./_prs-view";

/**
 * The PR feed is the tenant's work queue. The PR title is the row's
 * heading; owner/repo#N is the subtitle. Review status is Boop's axis,
 * GitHub state is a quiet chip, and the action is always the same:
 * review this PR now.
 *
 * BOOP-479: the first page renders server-side with the default
 * filters; _prs-view.tsx owns the toolbar state, the debounced
 * refetch on filter changes, the review-now trigger, and cursor
 * pagination from there.
 */
export default async function TenantPRsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);

  let initial: PRsResponse | null = null;
  let initialError: string | null = null;
  try {
    initial = await serverGet<PRsResponse>(
      `/api/tenants/${encodeURIComponent(slug)}/prs?limit=25`,
    );
  } catch (err) {
    initialError = tenantServerError(err, "load pull requests");
  }

  return (
    <PrsView
      slug={slug}
      initialPrs={initial?.prs ?? []}
      initialCursor={initial?.next_cursor ?? null}
      initialError={initialError}
    />
  );
}
