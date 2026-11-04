import type { TenantArtifactsResponse } from "@boop/api-client/tenant";
import { serverGet } from "@/lib/server-api";
import { ArtifactsView } from "./_artifacts-view";

/**
 * BOOP-38 / D4: the artifacts tab. BOOP-479: the tab is a server
 * component that fetches the artifact list when rendered; the
 * click-to-download state stays a client component in
 * _artifacts-view.tsx.
 */
export async function ArtifactsTab({
  slug,
  runID,
}: {
  slug: string;
  runID: string;
}) {
  const artifacts = await serverGet<TenantArtifactsResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/artifacts`,
  );
  return <ArtifactsView slug={slug} runID={runID} artifacts={artifacts} />;
}
