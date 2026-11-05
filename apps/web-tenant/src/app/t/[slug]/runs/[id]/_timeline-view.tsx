"use client";

import { useEffect, useState } from "react";
import {
  CodeBlock,
  CodeBlockContent,
  ActivityIcon,
  CheckIcon,
  CircleIcon,
  XIcon,
  ExecutionTrace,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
  stageStatusLabel,
  useExecutionEvents,
  type ExecutionEvent,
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

function SpanDetail({ eventsUrl, event, running }: { eventsUrl: string; event: ExecutionEvent; running: boolean }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState(false);
  const active = running && (event.status === "running" || event.status === "retrying");
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const load = async () => {
      try {
        const response = await fetch(`${eventsUrl}/${encodeURIComponent(event.span_id)}/detail`, {
          credentials: "include", headers: { Accept: "application/json" }, signal: controller.signal,
        });
        if (!response.ok) throw new Error("detail unavailable");
        const value = await response.json() as Detail;
        if (value.span_id !== event.span_id || !["available", "pending", "unavailable", "withheld"].includes(value.state) ||
          [value.reasoning, value.message, value.input, value.output].some((text) => text !== undefined && typeof text !== "string")) {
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
    return () => { stopped = true; controller.abort(); if (timer) clearTimeout(timer); };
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

function TaskRow({ stage, events, eventsUrl, running }: { stage: StageTimelineStage; events: ExecutionEvent[]; eventsUrl: string; running: boolean }) {
  const [open, setOpen] = useState<boolean>();
  const status = stageStatusLabel(stage);
  const active = running && (status === "running" || status === "retrying");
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
        <ExecutionTrace events={details} runActive={running} renderDetail={(event) => <SpanDetail eventsUrl={eventsUrl} event={event} running={running} />} />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

export function TimelineView({ eventsUrl, running, stages }: { eventsUrl: string; running: boolean; stages: StageTimelineStage[] }) {
  const { events, error, hasMore, loadMore } = useExecutionEvents(eventsUrl, running);
  const keys = new Set(stages.map((stage) => JSON.stringify([stage.scope ?? "", stage.stage])));
  const unmatched = events.filter((event) => !keys.has(JSON.stringify([event.scope ?? "", event.stage])));
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="tenant-timeline">
      {error ? <p role="status" className="m-0 text-muted-foreground">Timeline updates unavailable: {error}</p> : null}
      <Trace>
        {stages.map((stage) => <TaskRow key={`${stage.scope ?? ""}/${stage.stage}`} stage={stage} events={events.filter((event) => event.stage === stage.stage && (event.scope ?? "") === (stage.scope ?? ""))} eventsUrl={eventsUrl} running={running} />)}
      </Trace>
      <ExecutionTrace events={unmatched} includeStages runActive={running} renderDetail={(event) => <SpanDetail eventsUrl={eventsUrl} event={event} running={running} />} />
      {stages.length === 0 && events.length === 0 && !error ? <p className="m-0 text-muted-foreground">No activity recorded for this run.</p> : null}
      {hasMore ? <button type="button" className="w-fit rounded-md border border-input px-3 py-2 text-sm focus-visible:ring-3 focus-visible:ring-ring/50" onClick={loadMore}>Load more activity</button> : null}
    </div>
  );
}
