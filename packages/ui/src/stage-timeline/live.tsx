"use client";

import { StageTimeline, type StageTimelineProps } from "./index";
import { LoadMoreButton } from "../load-more-button";
import { deadlineExceededCopy, type RunLiveState } from "./live-state";
import { useExecutionEvents } from "./use-execution-events";

export type LiveStageTimelineProps = Omit<
  StageTimelineProps,
  "events" | "now" | "liveState"
> & {
  eventsUrl: string;
  liveState: RunLiveState;
  /** Pause automatic polling (WCAG 2.2.2). */
  paused?: boolean;
  /** Explicit wall-clock deadline (ISO string or epoch ms), if the run carries one. */
  deadlineAt?: string | number | null;
  /** Run timeout budget in seconds (e.g. `active_deadline_seconds`), if present. */
  activeDeadlineSeconds?: number | null;
  /** Run timeout budget in milliseconds, if present. */
  timeoutMs?: number | null;
};

export function LiveStageTimeline({
  eventsUrl,
  liveState,
  paused = false,
  deadlineAt,
  activeDeadlineSeconds,
  timeoutMs,
  ...timeline
}: LiveStageTimelineProps) {
  const { events, error, deadlineExceeded, hasMore, loadMore, now } =
    useExecutionEvents(eventsUrl, liveState, {
      paused,
      deadlineAt,
      activeDeadlineSeconds,
      timeoutMs,
      startedAt: timeline.startedAt,
      enqueuedAt: timeline.enqueuedAt,
    });
  const initialTime = Date.parse(timeline.startedAt);
  return (
    <>
      {error ? (
        <p role="status" className="text-xs text-muted-foreground">
          Execution events unavailable: {error}
        </p>
      ) : null}
      {deadlineExceeded ? (
        <p
          role="status"
          data-testid="stage-timeline-deadline"
          className="mb-2 text-xs text-muted-foreground"
        >
          {deadlineExceededCopy(liveState)}
        </p>
      ) : null}
      <StageTimeline
        {...timeline}
        events={events}
        now={now ?? (Number.isNaN(initialTime) ? 0 : initialTime)}
        liveState={liveState}
      />
      {hasMore ? (
        <LoadMoreButton className="mt-3" onClick={loadMore}>
          Load more execution events
        </LoadMoreButton>
      ) : null}
    </>
  );
}
