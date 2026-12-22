import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { TenantRun } from "@boop/api-client/tenant";
import { runApiPath, runSlicePath } from "./_run-api";
import { TimelineView } from "./_timeline-view";

export function StagesTab({ slug, runID, run }: { slug: string; runID: string; run: TenantRun }) {
  return (
    <Surface header={<SurfaceHeaderTitle title="Timeline" subtitle="The review's tasks, agents, and tool calls" />}>
      <TimelineView
        key={runID}
        runId={runID}
        runUrl={runApiPath(slug, runID)}
        eventsUrl={runSlicePath(slug, runID, "events")}
        lifecycleUrl={runSlicePath(slug, runID, "lifecycle")}
        initialStatus={run.status}
        initialStages={run.stages ?? []}
        startedAt={run.started_at}
        enqueuedAt={run.enqueued_at}
      />
    </Surface>
  );
}
