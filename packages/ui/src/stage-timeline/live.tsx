"use client";

import { StageTimeline, type StageTimelineProps } from "./index";
import { useExecutionEvents } from "./use-execution-events";

export function LiveStageTimeline({ eventsUrl, running, ...timeline }: Omit<StageTimelineProps, "events" | "now" | "runActive"> & {
  eventsUrl: string;
  running: boolean;
}) {
  const { events, error, hasMore, loadMore, now } = useExecutionEvents(eventsUrl, running);
  const initialTime = Date.parse(timeline.startedAt);
  return (
    <>
      {error ? <p role="status" className="text-xs text-muted-foreground">Execution events unavailable: {error}</p> : null}
      <StageTimeline {...timeline} events={events} now={now ?? (Number.isNaN(initialTime) ? 0 : initialTime)} runActive={running} />
      {hasMore ? <button type="button" className="mt-3 rounded-md border border-input px-3 py-2 text-sm focus-visible:ring-3 focus-visible:ring-ring/50" onClick={loadMore}>Load more execution events</button> : null}
    </>
  );
}
