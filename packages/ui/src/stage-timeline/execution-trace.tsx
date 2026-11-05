"use client";

import { useState, type ReactNode } from "react";
import { CircleAlertIcon, CircleCheckIcon, CircleHelpIcon, LoaderCircleIcon } from "lucide-react";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../components/ui/trace";
import { fmtDuration } from "../lib/duration";

/** Metadata-only transition recorded by the runner for one execution span. */
export type ExecutionEvent = {
  sequence: number;
  event_id: string;
  span_id: string;
  parent_span_id?: string;
  kind: "stage" | "expert" | "model_call" | "tool_call";
  status: "unknown" | "running" | "passed" | "failed" | "retrying";
  scope?: string;
  stage: string;
  name: string;
  recorded_at: string;
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
  duration_ms?: number;
  artifact_kind?: string;
  artifact_filename?: string;
};

export type ExecutionArtifact = { kind: string; s3_key?: string; uploaded?: boolean };

export type ExecutionSpan = {
  event: ExecutionEvent;
  firstSequence: number;
  children: ExecutionSpan[];
};

/** Fold transitions into spans without inferring missing outcomes or parents. */
export function buildExecutionTree(events: ExecutionEvent[], includeStages = false): ExecutionSpan[] {
  const spans = new Map<string, ExecutionSpan>();
  for (const event of [...events].sort((a, b) => a.sequence - b.sequence)) {
    if (!includeStages && event.kind === "stage") continue;
    const previous = spans.get(event.span_id);
    if (previous) previous.event = { ...previous.event, ...event };
    else spans.set(event.span_id, { event, firstSequence: event.sequence, children: [] });
  }
  const roots: ExecutionSpan[] = [];
  for (const span of spans.values()) {
    const parentId = span.event.parent_span_id;
    const parent = parentId ? spans.get(parentId) : undefined;
    let ancestor = parent;
    const visited = new Set([span.event.span_id]);
    while (ancestor && !visited.has(ancestor.event.span_id)) {
      visited.add(ancestor.event.span_id);
      ancestor = ancestor.event.parent_span_id ? spans.get(ancestor.event.parent_span_id) : undefined;
    }
    if (!parent || ancestor) roots.push(span);
    else parent.children.push(span);
  }
  return roots.sort((a, b) => a.firstSequence - b.firstSequence);
}

function spanTitle(event: ExecutionEvent, incomplete: boolean): string {
  const kind = event.kind === "expert" ? "Expert" : event.kind === "model_call" ? "Model call" : event.kind === "tool_call" ? "Tool" : "Stage";
  return `${kind} ${event.name}: ${incomplete ? "outcome not recorded" : event.status}`;
}

function SpanIcon({ status }: { status: ExecutionEvent["status"] }) {
  if (status === "passed") return <CircleCheckIcon />;
  if (status === "failed") return <CircleAlertIcon />;
  if (status === "running" || status === "retrying") return <LoaderCircleIcon className="motion-safe:animate-spin" />;
  return <CircleHelpIcon />;
}

function SpanRow({ span, artifacts, runActive, renderDetail }: { span: ExecutionSpan; artifacts: ExecutionArtifact[]; runActive?: boolean; renderDetail?: (event: ExecutionEvent) => ReactNode }) {
  const [open, setOpen] = useState<boolean>();
  const event = span.event;
  const incomplete = runActive === false && (event.status === "running" || event.status === "retrying");
  const status = incomplete ? "unknown" : event.status;
  const artifact = event.artifact_kind && event.artifact_filename
    ? artifacts.find((item) => item.kind === event.artifact_kind && item.uploaded !== false && item.s3_key?.split("/").at(-1) === event.artifact_filename)
    : undefined;
  const hasUsage = event.input_tokens !== undefined || event.output_tokens !== undefined || event.cost_usd !== undefined;
  const canShowDetail = Boolean(renderDetail) && (event.kind === "model_call" || event.kind === "tool_call");
  const hasDetails = span.children.length > 0 || Boolean(event.model) || hasUsage || Boolean(artifact) || canShowDetail;
  const line = (
    <TraceLine status={status === "failed" ? "error" : status === "running" || status === "retrying" ? "running" : undefined}>
      <TraceIcon><SpanIcon status={status} /></TraceIcon>
      <TraceTitle>{spanTitle(event, incomplete)}</TraceTitle>
      {event.duration_ms !== undefined ? <TraceDescription>{fmtDuration(event.duration_ms)}</TraceDescription> : null}
    </TraceLine>
  );
  if (!hasDetails) return <div data-testid={`execution-span-${event.span_id}`}>{line}</div>;
  return (
    <TraceCollapsible
      data-testid={`execution-span-${event.span_id}`}
      open={open ?? (status === "running" || status === "retrying")}
      onOpenChange={setOpen}
    >
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="flex flex-col gap-2 text-xs">
        {event.model ? <p className="m-0">Model: {event.model}</p> : null}
        {hasUsage ? (
          <p className="m-0">
            {event.input_tokens !== undefined ? `Input: ${event.input_tokens.toLocaleString()} tokens` : ""}
            {event.output_tokens !== undefined ? ` Output: ${event.output_tokens.toLocaleString()} tokens` : ""}
            {event.cost_usd !== undefined ? ` Cost: $${event.cost_usd.toFixed(4)}` : ""}
          </p>
        ) : null}
        {artifact ? <p className="m-0">Artifact available in the Artifacts tab: {event.artifact_filename}</p> : null}
        {canShowDetail ? renderDetail?.(event) : null}
        {span.children.length > 0 ? (
          <Trace>{span.children.map((child) => <SpanRow key={child.event.span_id} span={child} artifacts={artifacts} runActive={runActive} renderDetail={renderDetail} />)}</Trace>
        ) : null}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

export function ExecutionTrace({ events, artifacts = [], includeStages = false, runActive, renderDetail }: {
  events: ExecutionEvent[];
  artifacts?: ExecutionArtifact[];
  includeStages?: boolean;
  runActive?: boolean;
  renderDetail?: (event: ExecutionEvent) => ReactNode;
}) {
  const spans = buildExecutionTree(events, includeStages);
  if (spans.length === 0) return null;
  return <Trace data-testid="execution-trace">{spans.map((span) => <SpanRow key={span.event.span_id} span={span} artifacts={artifacts} runActive={runActive} renderDetail={renderDetail} />)}</Trace>;
}
