import { serverGet } from "@/lib/server-api";
import { tenantServerError } from "@/lib/action-error";
import type { TenantRunsResponse } from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { RunsView } from "./_runs-view";

/**
 * The runs feed is the operator view: what the system did, what it
 * cost, and which model ran. The PR feed answers "what needs me"; this
 * page answers "what happened". Both use the same toolbar, semantic
 * table, and mobile card patterns so the console has one idiom.
 *
 * BOOP-479: the first page renders server-side with the default
 * filters; _runs-view.tsx owns the toolbar state, the debounced
 * refetch on filter changes, and cursor pagination from there.
 */
export default async function TenantRunsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);

  let initial: TenantRunsResponse | null = null;
  let initialError: string | null = null;
  try {
    initial = await serverGet<TenantRunsResponse>(
      `/api/tenants/${encodeURIComponent(slug)}/runs?limit=25`,
    );
  } catch (err) {
    initialError = tenantServerError(err, "load runs");
  }

  return (
    <RunsView
      slug={slug}
      initialRuns={initial?.runs ?? []}
      initialCursor={initial?.next_cursor ?? null}
      initialError={initialError}
    />
  );
}
