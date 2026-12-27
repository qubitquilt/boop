import { getAdminTenantSummary, type TenantSummary } from "@boop/api-client/admin-tenant";
import { adminApi } from "../../../lib/admin-api";
import { TenantDetail } from "./tenant-detail";
import { decodeUrlSegment } from "@boop/ui/lib/url";

export async function generateMetadata(props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  return { title: decodeUrlSegment(id) };
}

export const dynamic = "force-dynamic";

export default async function TenantDetailPage(props: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const [params, sp] = await Promise.all([props.params, props.searchParams]);
  let summary: TenantSummary | null = null;
  let error: string | null = null;
  try {
    summary = await getAdminTenantSummary(await adminApi(), params.id);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return (
    <TenantDetail
      tenantId={params.id}
      summary={summary}
      error={error}
      initialTab={sp.tab}
    />
  );
}
