import { getAdminTenantSummary, type TenantSummary } from "@boop/api-client/admin-tenant";
import { adminApi } from "../../../lib/admin-api";
import { TenantDetail } from "./tenant-detail";
import { decodeUrlSegment } from "../../../lib/url-label";


// The tab title names the tenant the reader is on.
export async function generateMetadata(props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  return { title: decodeUrlSegment(id) };
}

// BOOP-43: the tenant-detail route. The server component
// fetches the summary once (the header's plan/paused
// state); the tabs are client components fetching through
// the same-origin /api/* proxy on demand.

export const dynamic = "force-dynamic";

export default async function TenantDetailPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  let summary: TenantSummary | null = null;
  let error: string | null = null;
  try {
    summary = await getAdminTenantSummary(await adminApi(), params.id);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return <TenantDetail tenantId={params.id} summary={summary} error={error} />;
}
