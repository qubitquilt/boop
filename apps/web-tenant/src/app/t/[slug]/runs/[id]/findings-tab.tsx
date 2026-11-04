import type { TenantFindingsResponse, TenantRun } from "@boop/api-client/tenant";
import { serverGet } from "@/lib/server-api";
import { FindingsTable } from "./_findings-table";

/**
 * BOOP-38: the findings tab. BOOP-479: the tab is a server
 * component that fetches its findings slice when rendered; the
 * table itself stays a client component (DataTable takes render
 * functions) in _findings-table.tsx.
 */
export async function FindingsTab({
  slug,
  runID,
  run,
}: {
  slug: string;
  runID: string;
  run: TenantRun;
}) {
  const findings = await serverGet<TenantFindingsResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/findings`,
  );
  return <FindingsTable run={run} findings={findings.findings} />;
}
