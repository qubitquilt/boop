import { StageTimeline, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { TenantArtifactsResponse, TenantRun } from "@boop/api-client/tenant";
import { serverGet } from "@/lib/server-api";

/**
 * BOOP-375: the stages tab.
 *
 * The tenant console draws the run's stages with the same component
 * the admin console uses, so the two surfaces match: the same stage
 * list, the same status, the same duration, and the same artifacts.
 *
 * The stage's telemetry is not on this tab: the tenant's telemetry
 * read is a run-level block, and the per-lens rows are admin-only.
 * The stage list still carries each stage's outcome and artifacts.
 *
 * BOOP-479: the tab fetches the artifact list it reads when it
 * renders; StageTimeline has no client state, so the whole tab is a
 * server component.
 */
export async function StagesTab({
  slug,
  runID,
  run,
}: {
  slug: string;
  runID: string;
  run: TenantRun;
}) {
  const artifacts = await serverGet<TenantArtifactsResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}/artifacts`,
  );
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Stages"
          subtitle="What the review did, stage by stage"
        />
      }
    >
      <StageTimeline
        stages={run.stages ?? []}
        artifacts={artifacts.artifacts ?? []}
        startedAt={run.started_at}
        endedAt={run.ended_at}
        showTelemetry={false}
      />
    </Surface>
  );
}
