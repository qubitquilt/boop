import type { TenantRunTelemetry } from "@boop/api-client/tenant";
import { serverGet } from "@/lib/server-api";
import { TelemetryView } from "./_telemetry-view";

/**
 * BOOP-38: the telemetry tab. BOOP-479: the tab is a server
 * component that fetches its telemetry slice when rendered; the
 * cards and the per-skill table stay a client component
 * (DataTable takes render functions) in _telemetry-view.tsx.
 */
export async function TelemetryTab({
  slug,
  runID,
}: {
  slug: string;
  runID: string;
}) {
  const telemetry = await serverGet<TenantRunTelemetry>(
    `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/telemetry`,
  );
  return <TelemetryView telemetry={telemetry} />;
}
