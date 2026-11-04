import { serverGet } from "@/lib/server-api";
import { tenantServerError } from "@/lib/action-error";
import type { TenantAuditResponse } from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { AuditView } from "./_audit-view";

/**
 * BOOP-41 / D6: the tenant-scoped audit log. BOOP-479: the first
 * page renders server-side with the default filters; _audit-view.tsx
 * owns the filter state, the debounced refetch on filter changes, the
 * event dialog, the CSV export, and cursor pagination from there.
 */
export default async function TenantAuditPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);

  let initial: TenantAuditResponse | null = null;
  let initialError: string | null = null;
  try {
    initial = await serverGet<TenantAuditResponse>(
      `/api/tenants/${encodeURIComponent(slug)}/audit?limit=50`,
    );
  } catch (err) {
    initialError = tenantServerError(err, "load audit events");
  }

  return (
    <AuditView
      slug={slug}
      initialEvents={initial?.events ?? []}
      initialCursor={initial?.next_cursor ?? null}
      initialError={initialError}
    />
  );
}
