"use client";

import { StageTimeline, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { TenantRun } from "@boop/api-client/tenant";
import type { TenantArtifactsResponse } from "@boop/api-client/tenant";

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
 */
export function StagesTab({
  run,
  artifacts,
}: {
  run: TenantRun;
  artifacts: TenantArtifactsResponse;
}) {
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
