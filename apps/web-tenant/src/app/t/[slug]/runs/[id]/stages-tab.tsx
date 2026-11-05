import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { TenantRun } from "@boop/api-client/tenant";
import { runSlicePath } from "./_run-api";
import { TimelineView } from "./_timeline-view";

export function StagesTab({ slug, runID, run }: { slug: string; runID: string; run: TenantRun }) {
  return (
    <Surface header={<SurfaceHeaderTitle title="Timeline" subtitle="The review's tasks, agents, and tool calls" />}>
      <TimelineView
        key={runID}
        eventsUrl={runSlicePath(slug, runID, "events")}
        running={run.status === "running" || run.status === "pending"}
        stages={run.stages ?? []}
      />
    </Surface>
  );
}
