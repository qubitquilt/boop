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
import { cn } from "../lib/utils";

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

function spanStatusClass(status: ExecutionEvent["status"]): string {
  switch (status) {
    case "passed":
      return "text-status-succeeded-fg";
    case "failed":
      return "text-status-failed-fg";
    case "running":
    case "retrying":
      return "text-status-running-fg";
    default:
      return "text-status-pending-fg";
  }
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
    <TraceLine
      status={status === "failed" ? "error" : status === "running" || status === "retrying" ? "running" : undefined}
      className="text-xs"
    >
      <TraceIcon className={cn("size-3.5 [&_svg]:size-3.5", spanStatusClass(status))}>
        <SpanIcon status={status} />
      </TraceIcon>
      <TraceTitle className="font-medium text-foreground">{spanTitle(event, incomplete)}</TraceTitle>
      {event.duration_ms !== undefined ? (
        <TraceDescription className="font-mono text-[11px]">{fmtDuration(event.duration_ms)}</TraceDescription>
      ) : null}
    </TraceLine>
  );
  if (!hasDetails) {
    return (
      <div data-testid={`execution-span-${event.span_id}`} className="py-0.5">
        {line}
      </div>
    );
  }
  return (
    <TraceCollapsible
      data-testid={`execution-span-${event.span_id}`}
      open={open ?? (status === "running" || status === "retrying")}
      onOpenChange={setOpen}
    >
      <TraceCollapsibleTrigger data-boop-touch="" className="min-h-6 py-0.5">
        {line}
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="flex flex-col gap-2 border-l border-border/80 pl-3 text-xs">
        {event.model || hasUsage ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-muted-foreground">
            {event.model ? <span>Model: {event.model}</span> : null}
            {event.input_tokens !== undefined ? <span>Input: {event.input_tokens.toLocaleString()} tokens</span> : null}
            {event.output_tokens !== undefined ? <span>Output: {event.output_tokens.toLocaleString()} tokens</span> : null}
            {event.cost_usd !== undefined ? <span>Cost: ${event.cost_usd.toFixed(4)}</span> : null}
          </div>
        ) : null}
        {artifact ? (
          <p className="m-0 text-[11px] text-muted-foreground">
            Artifact available in the Artifacts tab: {event.artifact_filename}
          </p>
        ) : null}
        {canShowDetail ? renderDetail?.(event) : null}
        {span.children.length > 0 ? (
          <Trace className="gap-1.5">
            {span.children.map((child) => (
              <SpanRow
                key={child.event.span_id}
                span={child}
                artifacts={artifacts}
                runActive={runActive}
                renderDetail={renderDetail}
              />
            ))}
          </Trace>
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
  return (
    <Trace data-testid="execution-trace" className="gap-1.5">
      {spans.map((span) => (
        <SpanRow
          key={span.event.span_id}
          span={span}
          artifacts={artifacts}
          runActive={runActive}
          renderDetail={renderDetail}
        />
      ))}
    </Trace>
  );
}
