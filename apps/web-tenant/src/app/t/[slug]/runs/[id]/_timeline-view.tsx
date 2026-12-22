"use client";

import { useEffect, useState } from "react";
import type { TenantRun } from "@boop/api-client/tenant";
import {
  CodeBlock,
  CodeBlockContent,
  ActivityIcon,
  CheckIcon,
  CircleIcon,
  XIcon,
  ExecutionTrace,
  LiveToggle,
  LoadMoreButton,
  RunLifecycleStrip,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
  deadlineExceededCopy,
  isLiveRunState,
  liveStateStatusCopy,
  stageStatusLabel,
  toRunLiveState,
  useExecutionEvents,
  useLivePause,
  useRunLifecycle,
  useRunStatusPolling,
  type ExecutionEvent,
  type RunLiveState,
  type StageTimelineStage,
} from "@boop/ui";
import { fmtDuration } from "@boop/ui/lib/duration";

type Detail = {
  span_id: string;
  state: "available" | "pending" | "unavailable" | "withheld";
  reasoning?: string;
  message?: string;
  input?: string;
  output?: string;
  redacted?: boolean;
  truncated?: boolean;
};

function Reasoning({ text, running }: { text: string; running: boolean }) {
  const [open, setOpen] = useState<boolean>();
  return (
    <Trace>
      <TraceCollapsible open={open ?? running} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger>
          <TraceLine status={running ? "running" : undefined}>
            <TraceTitle>{running ? "Thinking" : "Thought"}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="whitespace-pre-wrap text-foreground">{text}</TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

function SpanDetail({
  eventsUrl,
  event,
  pollActive,
}: {
  eventsUrl: string;
  event: ExecutionEvent;
  pollActive: boolean;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState(false);
  const active = pollActive && (event.status === "running" || event.status === "retrying");
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const load = async () => {
      try {
        const response = await fetch(`${eventsUrl}/${encodeURIComponent(event.span_id)}/detail`, {
          credentials: "include",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("detail unavailable");
        const value = (await response.json()) as Detail;
        if (
          value.span_id !== event.span_id ||
          !["available", "pending", "unavailable", "withheld"].includes(value.state) ||
          [value.reasoning, value.message, value.input, value.output].some(
            (text) => text !== undefined && typeof text !== "string",
          )
        ) {
          throw new Error("invalid detail");
        }
        if (stopped) return;
        setDetail(value);
        setError(false);
        if (active && value.state === "pending") timer = setTimeout(load, 5000);
      } catch {
        if (!stopped && !controller.signal.aborted) setError(true);
      }
    };
    void load();
    return () => {
      stopped = true;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [eventsUrl, event.span_id, event.sequence, active]);

  if (error) return <p role="status" className="m-0 text-muted-foreground">Details could not be loaded.</p>;
  if (!detail) return <p role="status" className="m-0 text-muted-foreground">Loading details.</p>;
  if (detail.state === "pending") return <p className="m-0 text-muted-foreground">Details are not available yet.</p>;
  if (detail.state === "unavailable") return <p className="m-0 text-muted-foreground">No details were recorded.</p>;
  if (detail.state === "withheld") return <p className="m-0 text-muted-foreground">Details were withheld to protect sensitive data.</p>;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {detail.reasoning ? <Reasoning text={detail.reasoning} running={active} /> : null}
      {detail.message ? <p className="m-0 whitespace-pre-wrap text-foreground">{detail.message}</p> : null}
      {detail.input ? <CodeBlock size="sm"><CodeBlockContent wrap aria-label="Tool input">{detail.input}</CodeBlockContent></CodeBlock> : null}
      {detail.output ? <CodeBlock size="sm"><CodeBlockContent wrap aria-label="Tool output">{detail.output}</CodeBlockContent></CodeBlock> : null}
      {detail.redacted || detail.truncated ? <p className="m-0 text-muted-foreground">Some details were withheld or shortened.</p> : null}
    </div>
  );
}

function TaskRow({
  stage,
  events,
  eventsUrl,
  liveState,
  pollActive,
}: {
  stage: StageTimelineStage;
  events: ExecutionEvent[];
  eventsUrl: string;
  liveState: RunLiveState;
  pollActive: boolean;
}) {
  const [open, setOpen] = useState<boolean>();
  const status = stageStatusLabel(stage);
  const runActive = isLiveRunState(liveState);
  const active = liveState === "running" && (status === "running" || status === "retrying");
  const details = events.filter((event) => event.kind !== "stage");
  const line = (
    <TraceLine status={status === "failed" ? "error" : active ? "running" : undefined}>
      <TraceIcon>{status === "passed" ? <CheckIcon /> : status === "failed" ? <XIcon /> : active ? <ActivityIcon /> : <CircleIcon />}</TraceIcon>
      <TraceTitle>{stage.scope ? `${stage.scope} / ` : ""}{stage.stage}: {status}</TraceTitle>
      {typeof stage.duration_ms === "number" ? <TraceDescription>{fmtDuration(stage.duration_ms)}</TraceDescription> : null}
    </TraceLine>
  );
  if (details.length === 0) return <div data-testid={`stage-row-${stage.stage}`}>{line}</div>;
  return (
    <TraceCollapsible data-testid={`stage-row-${stage.stage}`} open={open ?? active} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <ExecutionTrace
          events={details}
          runActive={runActive}
          renderDetail={(event) => <SpanDetail eventsUrl={eventsUrl} event={event} pollActive={pollActive} />}
        />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

export type TimelineViewProps = {
  runId: string;
  runUrl: string;
  eventsUrl: string;
  lifecycleUrl?: string;
  initialStatus: TenantRun["status"];
  initialStages: StageTimelineStage[];
  startedAt?: string;
  enqueuedAt?: string;
  waitingOn?: string;
  deadlineAt?: string | number | null;
  activeDeadlineSeconds?: number | null;
  timeoutMs?: number | null;
};

export function TimelineView({
  runId,
  runUrl,
  eventsUrl,
  lifecycleUrl,
  initialStatus,
  initialStages,
  startedAt: initialStartedAt,
  enqueuedAt: initialEnqueuedAt,
  waitingOn,
  deadlineAt,
  activeDeadlineSeconds,
  timeoutMs,
}: TimelineViewProps) {
  const [status, setStatus] = useState<string>(initialStatus);
  const [stages, setStages] = useState<StageTimelineStage[]>(initialStages);
  const [startedAt, setStartedAt] = useState<string | undefined>(initialStartedAt);
  const [enqueuedAt, setEnqueuedAt] = useState<string | undefined>(initialEnqueuedAt);

  const liveState = toRunLiveState(status);
  const [wasLive, setWasLive] = useState<boolean>(() => isLiveRunState(toRunLiveState(initialStatus)));
  useEffect(() => {
    if (isLiveRunState(liveState)) setWasLive(true);
  }, [liveState]);

  const { paused, togglePaused } = useLivePause(runId);

  const runPoll = useRunStatusPolling<TenantRun>(runUrl, {
    liveState,
    paused,
    startedAt,
    enqueuedAt,
    deadlineAt,
    activeDeadlineSeconds,
    timeoutMs,
  });

  useEffect(() => {
    const next = runPoll.data;
    if (!next) return;
    setStatus(next.status);
    if (next.stages) setStages(next.stages);
    if (next.started_at !== undefined) setStartedAt(next.started_at);
    if (next.enqueued_at !== undefined) setEnqueuedAt(next.enqueued_at);
  }, [runPoll.data]);

  const {
    events,
    error,
    deadlineExceeded: eventsDeadlineExceeded,
    hasMore,
    loadMore,
    now,
  } = useExecutionEvents(eventsUrl, liveState, {
    paused,
    startedAt,
    enqueuedAt,
    deadlineAt,
    activeDeadlineSeconds,
    timeoutMs,
  });

  const lifecycle = useRunLifecycle(lifecycleUrl, status);

  const deadlineExceeded = runPoll.deadlineExceeded || eventsDeadlineExceeded;
  const pollActive = liveState === "running" && !paused && !deadlineExceeded;
  const runActive = isLiveRunState(liveState);
  const waitingNotice = liveStateStatusCopy(liveState, { enqueuedAt, waitingOn, now });

  const keys = new Set(stages.map((stage) => JSON.stringify([stage.scope ?? "", stage.stage])));
  const unmatched = events.filter((event) => !keys.has(JSON.stringify([event.scope ?? "", event.stage])));
  const combinedError = runPoll.error ?? error;

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="tenant-timeline">
      {wasLive ? (
        <div className="flex items-center justify-end">
          <LiveToggle
            liveState={liveState}
            paused={paused}
            onToggle={togglePaused}
            deadlineExceeded={deadlineExceeded}
          />
        </div>
      ) : null}
      {combinedError ? (
        <p role="status" className="m-0 text-muted-foreground">
          Timeline updates unavailable: {combinedError}
        </p>
      ) : null}
      {deadlineExceeded ? (
        <p role="status" data-testid="timeline-deadline" className="m-0 text-xs text-muted-foreground">
          {deadlineExceededCopy(liveState)}
        </p>
      ) : null}
      {waitingNotice ? (
        <div
          role="status"
          data-testid="timeline-live-status"
          className="rounded-sm border border-border bg-card px-3 py-2 text-sm text-muted-foreground"
        >
          <p className="m-0 font-medium text-foreground">{waitingNotice.heading}</p>
          {waitingNotice.detail ? <p className="m-0 mt-0.5 text-xs">{waitingNotice.detail}</p> : null}
        </div>
      ) : null}
      <RunLifecycleStrip waypoints={lifecycle.waypoints} now={now ?? undefined} />
      <Trace>
        {stages.map((stage) => (
          <TaskRow
            key={`${stage.scope ?? ""}/${stage.stage}`}
            stage={stage}
            events={events.filter((event) => event.stage === stage.stage && (event.scope ?? "") === (stage.scope ?? ""))}
            eventsUrl={eventsUrl}
            liveState={liveState}
            pollActive={pollActive}
          />
        ))}
      </Trace>
      <ExecutionTrace
        events={unmatched}
        includeStages
        runActive={runActive}
        renderDetail={(event) => <SpanDetail eventsUrl={eventsUrl} event={event} pollActive={pollActive} />}
      />
      {stages.length === 0 && events.length === 0 && !combinedError && !waitingNotice ? (
        <p className="m-0 text-muted-foreground">
          {liveState === "running"
            ? "Run is starting — waiting for execution events."
            : "No activity recorded for this run."}
        </p>
      ) : null}
      {hasMore ? <LoadMoreButton onClick={loadMore}>Load more activity</LoadMoreButton> : null}
    </div>
  );
}
