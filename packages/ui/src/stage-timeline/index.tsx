"use client";

import { Fragment, useMemo, useState, type ReactNode } from "react";
import {
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  LoaderCircleIcon,
} from "lucide-react";

import { CodeBlock, CodeBlockContent } from "../components/ui/code-block";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../components/ui/trace";
import { fmtDuration } from "../lib/duration";
import { cn } from "../lib/utils";
import { ExecutionTrace, type ExecutionEvent } from "./execution-trace";
import { liveStateStatusCopy, type RunLiveState } from "./live-state";

/**
 * The stage timeline: the shared waterfall rendering of a run's stages.
 *
 * Groups scoped sub-stages (e.g. `scope: "sniff"`) under their parent macro
 * stage on one shared run time axis while preserving orphan sub-stages,
 * inline durations, status badges, summary metrics, and expandable panels
 * for artifacts, telemetry, execution spans, and raw `meta` JSON.
 */

/**
 * The stage's outcome. "unknown" means the runner reported none.
 *
 * This is the spec's `RunStageStatus`
 * (apps/api/openapi.yaml); the receiver enforces it and the runner
 * sends it. The copy is here because the shared component does not
 * depend on the generated client.
 */
export type StageStatus =
  | "unknown"
  | "running"
  | "passed"
  | "failed"
  | "retrying";

/** One stage, as the timeline needs it. */
export type StageTimelineStage = {
  /**
   * The store's row id. The member-facing projection does not carry
   * it, so it is absent there - the key falls back to the stage's own
   * (scope, name) pair.
   */
  id?: number;
  /** The macro stage a sub-stage lives in; empty for a macro stage. */
  scope?: string;
  stage: string;
  status?: StageStatus;
  attempts?: number;
  started_at: string;
  ended_at?: string;
  duration_ms?: number;
  meta?: string;
};

/** One artifact, as the timeline needs it. */
export type StageTimelineArtifact = {
  id: number;
  kind: string;
  size_bytes: number;
  s3_key?: string;
  uploaded?: boolean;
  /** The stage that produced it; empty for a run-level artifact. */
  stage?: string;
  /** The macro stage the stage lives in; empty for a macro stage. */
  scope?: string;
};

/** One telemetry row, as the timeline needs it. */
export type StageTimelineTelemetry = {
  lens: string;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  /** The stage the row belongs to; empty for a run-level row. */
  stage?: string;
};

export type StageHierarchyGroup = {
  stage: StageTimelineStage;
  children: StageTimelineStage[];
};

export type StageTimelineProps = {
  stages: StageTimelineStage[];
  artifacts?: StageTimelineArtifact[];
  telemetry?: StageTimelineTelemetry[];
  /** Metadata-only execution transitions, when the runner reported them. */
  events?: ExecutionEvent[];
  /** The run's start, for the timeline's scale. */
  startedAt: string;
  /** The run's enqueue time, for queued/parked wait context. */
  enqueuedAt?: string;
  /** Optional queue/park reason when the run carries one. */
  waitingOn?: string;
  /** The run's end, when it has one. */
  endedAt?: string;
  /** A clock value supplied by a live client to keep server rendering stable. */
  now?: number;
  /** Normalized live-polling state for the run (#1050). */
  liveState?: RunLiveState;
  /** Show the artifacts each stage produced. */
  showArtifacts?: boolean;
  /** Show the telemetry each stage spent. */
  showTelemetry?: boolean;
  /** Show the metadata each stage recorded. */
  showMeta?: boolean;
};

function stageMs(stage: StageTimelineStage): number | null {
  if (typeof stage.duration_ms === "number") return stage.duration_ms;
  const start = Date.parse(stage.started_at);
  if (Number.isNaN(start)) return null;
  const end = stage.ended_at ? Date.parse(stage.ended_at) : Number.NaN;
  if (Number.isNaN(end)) return null;
  return end - start;
}

export function stageStatusLabel(stage: StageTimelineStage): StageStatus {
  switch (stage.status) {
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "running":
      return "running";
    case "retrying":
      return "retrying";
    default:
      // The runner reports the outcome itself, so a stage with none
      // is one the runner never told us about. Reading a missing
      // end as "running" would claim a stage is in flight when the
      // runner may never have started it.
      return "unknown";
  }
}

/** True when the stage has a terminal outcome - the bar is solid, not hatched. */
function isTerminalStage(stage: StageTimelineStage): boolean {
  return stage.status === "passed" || stage.status === "failed";
}

/**
 * The stage's state, derived once from the end stamp and the status
 * the runner reported.
 *
 * The bar, the label, and the tooltip all read this, so a row cannot
 * say "passed" beside a hatched "open" bar.
 */
export type StageState = "open" | "unknown" | "closed";

export function stageState(stage: StageTimelineStage): StageState {
  if (stage.ended_at) return "closed";
  // The runner reported a terminal outcome but nothing stamped the
  // end. The outcome is the truth, so the bar is solid.
  if (isTerminalStage(stage)) return "closed";
  // The runner never told us how the stage ended.
  if (stage.status === "unknown") return "unknown";
  return "open";
}

function statusColor(status: string): string {
  switch (status) {
    case "passed":
      return "var(--boop-status-succeeded-fg)";
    case "failed":
      return "var(--boop-status-failed-fg)";
    case "running":
    case "retrying":
      return "var(--boop-status-running-fg)";
    default:
      return "var(--boop-status-pending-fg)";
  }
}

function groupKey(stage: StageTimelineStage): string {
  return `${stage.scope ?? ""}/${stage.stage}`;
}

/**
 * Group scoped sub-stages under their matching macro stage (`macro.stage === sub.scope`).
 * Orphan sub-stages (whose scope has no matching macro row) stay top-level at
 * their recorded index so row order matches the shared time axis and no
 * recorded stage is ever dropped.
 */
export function groupStagesHierarchy(stages: StageTimelineStage[]): StageHierarchyGroup[] {
  const macroNames = new Set(stages.filter((s) => !s.scope).map((s) => s.stage));
  const macroByName = new Map<string, StageHierarchyGroup>();
  const groups: StageHierarchyGroup[] = [];
  const children: StageTimelineStage[] = [];

  for (const stage of stages) {
    if (!stage.scope) {
      const entry: StageHierarchyGroup = { stage, children: [] };
      groups.push(entry);
      if (!macroByName.has(stage.stage)) {
        macroByName.set(stage.stage, entry);
      }
    } else if (macroNames.has(stage.scope)) {
      children.push(stage);
    } else {
      groups.push({ stage, children: [] });
    }
  }

  for (const child of children) {
    const parent = child.scope ? macroByName.get(child.scope) : undefined;
    if (parent) {
      parent.children.push(child);
    }
  }

  return groups;
}

/**
 * The stage's artifacts: the ones the stage link names. A run-level
 * artifact (no stage) belongs to the run, not to a stage.
 */
function artifactsFor(
  stage: StageTimelineStage,
  artifacts: StageTimelineArtifact[],
): StageTimelineArtifact[] {
  const scope = stage.scope ?? "";
  return artifacts.filter((a) => a.stage === stage.stage && (a.scope ?? "") === scope);
}

/**
 * The stage's telemetry: the rows the stage link names. The
 * run-level rows (no stage) are the run's aggregate and belong to no
 * stage, so they are not repeated on every row.
 */
function telemetryFor(
  stage: StageTimelineStage,
  telemetry: StageTimelineTelemetry[],
): StageTimelineTelemetry[] {
  return telemetry.filter((t) => t.stage === stage.stage);
}

/**
 * The stage's metadata, pretty-printed. The runner writes it as
 * opaque JSON, so it is passed through as JSON and never parsed into
 * meaning - the pretty-printing is a reading convenience, not an
 * interpretation. A blob that is not JSON is shown as it arrived.
 */
function prettyMeta(meta: string): string {
  try {
    return JSON.stringify(JSON.parse(meta), null, 2);
  } catch {
    return meta;
  }
}

function defaultChildExpanded(children: StageTimelineStage[]): boolean {
  return children.some((child) => {
    const st = stageStatusLabel(child);
    return st === "failed" || st === "running" || st === "retrying";
  });
}

function StatusGlyph({ status }: { status: StageStatus }) {
  if (status === "passed") return <CircleCheckIcon />;
  if (status === "failed") return <CircleAlertIcon />;
  if (status === "running" || status === "retrying") {
    return <LoaderCircleIcon className="motion-safe:animate-spin" />;
  }
  return <CircleHelpIcon />;
}

const WATERFALL_GRID =
  "grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 sm:grid-cols-[minmax(150px,1.5fr)_minmax(0,3.2fr)_72px_104px] sm:gap-x-3";

type RenderRowProps = {
  stage: StageTimelineStage;
  isNested: boolean;
  childCount: number;
  failedChildCount: number;
  isExpanded: boolean;
  onToggleExpand?: () => void;
  t0: number;
  t1: number;
  span: number;
  artifacts: StageTimelineArtifact[];
  telemetry: StageTimelineTelemetry[];
  events: ExecutionEvent[];
  runActive?: boolean;
  showArtifacts: boolean;
  showTelemetry: boolean;
  showMeta: boolean;
};

function StageWaterfallRow({
  stage,
  isNested,
  childCount,
  failedChildCount,
  isExpanded,
  onToggleExpand,
  t0,
  t1,
  span,
  artifacts,
  telemetry,
  events,
  runActive,
  showArtifacts,
  showTelemetry,
  showMeta,
}: RenderRowProps) {
  const status = stageStatusLabel(stage);
  const state = stageState(stage);
  const ms = stageMs(stage);
  const start = Date.parse(stage.started_at);
  const left = Number.isNaN(start) ? 0 : (start - t0) / span;
  const terminal = isTerminalStage(stage);
  // BOOP-415: a terminal stage with no ended_at has no known duration and
  // renders no growing bar against Date.now().
  const stageEnd = stage.ended_at
    ? Date.parse(stage.ended_at)
    : terminal
      ? Number.NaN
      : t1;
  const elapsed =
    Number.isNaN(start) || Number.isNaN(stageEnd) ? null : Math.max(0, stageEnd - start);
  const width = elapsed !== null ? elapsed / span : 0;
  const duration = ms ?? (terminal ? null : elapsed);
  const tooltip =
    state === "open" ? "open" : duration !== null ? fmtDuration(duration) : status;

  const stageArtifacts = artifactsFor(stage, artifacts);
  const stageTelemetry = telemetryFor(stage, telemetry);
  const stageEvents = events.filter(
    (event) => event.stage === stage.stage && (event.scope ?? "") === (stage.scope ?? ""),
  );
  const hasTraceEvents = stageEvents.some((event) => event.kind !== "stage");
  const hasDetails =
    (showArtifacts && stageArtifacts.length > 0) ||
    (showTelemetry && stageTelemetry.length > 0) ||
    hasTraceEvents ||
    (showMeta && Boolean(stage.meta));

  const cost = stageTelemetry.reduce((sum, row) => sum + (row.cost_usd || 0), 0);
  const tokens = stageTelemetry.reduce(
    (sum, row) => sum + (row.input_tokens || 0) + (row.output_tokens || 0),
    0,
  );
  const barWidthPct = Math.max(0, Math.min(1, width)) * 100;

  return (
    <div
      data-testid={`stage-row-${stage.stage}`}
      data-stage-status={status}
      className={cn(
        WATERFALL_GRID,
        "border-b border-border/60 px-2.5 py-2 transition-colors hover:bg-muted/30 sm:px-3",
        isNested && "border-l-2 border-l-primary/30 bg-muted/15 pl-4 sm:pl-6",
      )}
    >
      {/* Stage label */}
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <TraceLine
            status={
              status === "failed"
                ? "error"
                : status === "running" || status === "retrying"
                  ? "running"
                  : undefined
            }
            className="min-w-0 max-w-full text-xs"
          >
            <TraceIcon
              className="size-3.5 [&_svg]:size-3.5"
              style={{ color: statusColor(status) }}
            >
              <StatusGlyph status={status} />
            </TraceIcon>
            <TraceTitle
              className={cn(
                "whitespace-normal break-words sm:truncate",
                isNested ? "font-normal text-muted-foreground" : "font-medium text-foreground",
              )}
            >
              {isNested
                ? stage.stage
                : stage.scope
                  ? `${stage.scope} · ${stage.stage}`
                  : stage.stage}
            </TraceTitle>
          </TraceLine>
          {childCount > 0 && onToggleExpand ? (
            <button
              type="button"
              data-boop-touch=""
              aria-expanded={isExpanded}
              onClick={onToggleExpand}
              className="inline-flex min-h-5 items-center gap-0.5 rounded-sm border border-border bg-muted/60 px-1.5 py-0 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
            >
              <ChevronRightIcon
                className={cn(
                  "size-3 shrink-0 motion-safe:transition-transform",
                  isExpanded && "rotate-90",
                )}
                aria-hidden="true"
              />
              <span>
                {childCount} {childCount === 1 ? "sub-stage" : "sub-stages"}
              </span>
              {failedChildCount > 0 ? (
                <span className="ml-0.5 text-status-failed-fg">
                  · {failedChildCount} failed
                </span>
              ) : null}
            </button>
          ) : null}
        </div>
      </div>

      {/* Shared-axis bar */}
      <div className="relative h-5 min-w-0 overflow-hidden rounded-sm border border-border/50 bg-muted/60">
        {[25, 50, 75].map((g) => (
          <span
            key={g}
            aria-hidden="true"
            className="pointer-events-none absolute top-0 bottom-0 w-px bg-border/60"
            style={{ left: `${g}%` }}
          />
        ))}
        <div
          data-testid={`stage-bar-${stage.stage}`}
          title={`${stage.stage} · ${tooltip}`}
          style={{
            position: "absolute",
            left: `${Math.max(0, Math.min(1, left)) * 100}%`,
            width: `${barWidthPct}%`,
            minWidth: barWidthPct > 0 ? 3 : undefined,
            height: "100%",
            background:
              state === "open"
                ? "repeating-linear-gradient(45deg, var(--boop-border), var(--boop-border) var(--boop-spacing-xs), transparent var(--boop-spacing-xs), transparent var(--boop-spacing-sm))"
                : statusColor(status),
            opacity: state === "open" ? 1 : 0.4 + Math.min(0.6, width),
            border: state === "open" ? "1px solid var(--boop-border)" : undefined,
          }}
        />
      </div>

      {/* Duration (desktop column) */}
      <div className="hidden text-right font-mono text-xs tabular-nums text-muted-foreground sm:block">
        {duration !== null ? fmtDuration(duration) : "—"}
      </div>

      {/* Status + attempts (+ mobile duration) */}
      <div className="flex flex-col items-end text-right">
        <span
          className="text-xs font-medium whitespace-nowrap"
          style={{ color: statusColor(status) }}
        >
          {status}
          {typeof stage.attempts === "number" && stage.attempts > 1
            ? ` · ${stage.attempts} attempts`
            : ""}
        </span>
        {duration !== null ? (
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground sm:hidden">
            {fmtDuration(duration)}
          </span>
        ) : null}
      </div>

      {/* Inline metadata chips, execution spans, and raw meta JSON */}
      {hasDetails ? (
        <div className="col-span-full mt-1 flex flex-col gap-1.5 sm:pl-5">
          {(showArtifacts && stageArtifacts.length > 0) ||
          (showTelemetry && stageTelemetry.length > 0) ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {showArtifacts && stageArtifacts.length > 0 ? (
                <span
                  data-testid={`stage-artifacts-${stage.stage}`}
                  className="inline-flex items-center rounded-sm border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground"
                >
                  {stageArtifacts.map((a) => a.kind).join(", ")}
                </span>
              ) : null}
              {showTelemetry && stageTelemetry.length > 0 ? (
                <span
                  data-testid={`stage-telemetry-${stage.stage}`}
                  className="inline-flex items-center rounded-sm border border-border bg-card px-2 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground"
                >
                  {stageTelemetry.length} {stageTelemetry.length === 1 ? "lens row" : "lens rows"} ·{" "}
                  {tokens.toLocaleString()} tokens · ${cost.toFixed(4)}
                </span>
              ) : null}
            </div>
          ) : null}

          {hasTraceEvents ? (
            <div className="border-l-2 border-border/80 pl-3 py-0.5">
              <ExecutionTrace
                events={stageEvents}
                artifacts={showArtifacts ? stageArtifacts : []}
                runActive={runActive}
              />
            </div>
          ) : null}

          {showMeta && stage.meta ? (
            <div data-testid={`stage-meta-${stage.stage}`}>
              <TraceCollapsible>
                <TraceCollapsibleTrigger data-boop-touch="" className="min-h-6">
                  <TraceLine className="text-[11px]">
                    <TraceTitle>{stage.stage} meta</TraceTitle>
                  </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent>
                  <CodeBlock size="sm">
                    <CodeBlockContent wrap className="max-h-60" aria-label={`${stage.stage} meta`}>
                      {prettyMeta(stage.meta)}
                    </CodeBlockContent>
                  </CodeBlock>
                </TraceCollapsibleContent>
              </TraceCollapsible>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function StageTimeline({
  stages,
  artifacts = [],
  telemetry = [],
  events = [],
  startedAt,
  enqueuedAt,
  waitingOn,
  endedAt,
  now,
  liveState,
  showArtifacts = true,
  showTelemetry = true,
  showMeta = false,
}: StageTimelineProps): ReactNode {
  const [failedOnly, setFailedOnly] = useState(false);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});

  const groups = useMemo(() => groupStagesHierarchy(stages), [stages]);
  const subStageCount = useMemo(
    () => groups.reduce((sum, g) => sum + g.children.length, 0),
    [groups],
  );

  const runActive = liveState !== undefined ? liveState !== "terminal" : undefined;
  const waitingNotice =
    liveState !== undefined
      ? liveStateStatusCopy(liveState, { enqueuedAt, waitingOn, now })
      : null;

  if (stages.length === 0) {
    return (
      <div>
        {waitingNotice ? (
          <div
            role="status"
            data-testid="stage-timeline-empty"
            className="flex flex-col gap-1 rounded-sm border border-border bg-muted/30 px-3 py-2 text-sm text-muted-foreground"
          >
            <p className="m-0 font-medium text-foreground">{waitingNotice.heading}</p>
            {waitingNotice.detail ? <p className="m-0 text-xs">{waitingNotice.detail}</p> : null}
          </div>
        ) : (
          <p data-testid="stage-timeline-empty" className="text-sm text-muted-foreground">
            No stage rows recorded for this run.
          </p>
        )}
        <ExecutionTrace
          events={events}
          artifacts={showArtifacts ? artifacts : []}
          runActive={runActive}
          includeStages
        />
      </div>
    );
  }

  const stageKeys = new Set(stages.map((stage) => JSON.stringify([stage.scope ?? "", stage.stage])));
  const unmatchedEvents = events.filter(
    (event) => !stageKeys.has(JSON.stringify([event.scope ?? "", event.stage])),
  );

  const runStart = Date.parse(startedAt);
  const runEnd = endedAt ? Date.parse(endedAt) : now ?? Date.now();
  const stageStarts = stages
    .map((s) => Date.parse(s.started_at))
    .filter((n) => !Number.isNaN(n));
  const anchors = [runStart, ...stageStarts].filter((n) => !Number.isNaN(n));
  const t0 = anchors.length ? Math.min(...anchors) : 0;
  const t1 = Math.max(Number.isNaN(runEnd) ? t0 : runEnd, t0);
  const span = Math.max(1, t1 - t0);

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => ({
    f,
    label: fmtDuration(Math.round(span * f)),
  }));

  let passedCount = 0;
  let failedCount = 0;
  let activeCount = 0;
  for (const s of stages) {
    const st = stageStatusLabel(s);
    if (st === "passed") passedCount += 1;
    else if (st === "failed") failedCount += 1;
    else if (st === "running" || st === "retrying") activeCount += 1;
  }

  const groupsWithChildren = groups.filter((g) => g.children.length > 0);
  const allExpanded =
    groupsWithChildren.length > 0 &&
    groupsWithChildren.every((g) => {
      const key = groupKey(g.stage);
      return expandedOverrides[key] ?? defaultChildExpanded(g.children);
    });

  const toggleAllGroups = () => {
    const next = !allExpanded;
    const overrides: Record<string, boolean> = {};
    for (const g of groupsWithChildren) {
      overrides[groupKey(g.stage)] = next;
    }
    setExpandedOverrides(overrides);
  };

  const visibleGroups = failedOnly
    ? groups.filter(
        (g) =>
          stageStatusLabel(g.stage) === "failed" ||
          g.children.some((c) => stageStatusLabel(c) === "failed"),
      )
    : groups;

  return (
    <Trace data-testid="stage-timeline" className="gap-0">
      {waitingNotice ? (
        <div
          role="status"
          data-testid="stage-timeline-status"
          className="mb-3 rounded-sm border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
        >
          <p className="m-0 font-medium text-foreground">{waitingNotice.heading}</p>
          {waitingNotice.detail ? <p className="m-0 mt-0.5">{waitingNotice.detail}</p> : null}
        </div>
      ) : null}

      {/* Summary & quick filters */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border bg-muted/20 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
          <span className="font-medium text-foreground">
            {groups.length} {groups.length === 1 ? "stage" : "stages"}
            {subStageCount > 0 ? ` · ${subStageCount} sub-stages` : ""}
          </span>
          {passedCount > 0 ? (
            <span className="text-status-succeeded-fg">{passedCount} passed</span>
          ) : null}
          {failedCount > 0 ? (
            <span className="text-status-failed-fg">{failedCount} failed</span>
          ) : null}
          {activeCount > 0 ? (
            <span className="text-status-running-fg">{activeCount} running</span>
          ) : null}
          <span className="font-mono tabular-nums">Span {fmtDuration(span)}</span>
        </div>

        {failedCount > 0 || subStageCount > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {failedCount > 0 ? (
              <div
                role="group"
                aria-label="Filter stages"
                className="inline-flex overflow-hidden rounded-sm border border-input bg-card"
              >
                <button
                  type="button"
                  data-boop-touch=""
                  aria-pressed={!failedOnly}
                  onClick={() => setFailedOnly(false)}
                  className={cn(
                    "min-h-6 px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring",
                    !failedOnly
                      ? "bg-accent text-accent-foreground"
                      : "text-muted-foreground hover:bg-muted",
                  )}
                >
                  All
                </button>
                <button
                  type="button"
                  data-boop-touch=""
                  aria-pressed={failedOnly}
                  onClick={() => setFailedOnly(true)}
                  className={cn(
                    "min-h-6 border-l border-input px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring",
                    failedOnly
                      ? "bg-status-failed-bg text-status-failed-fg"
                      : "text-muted-foreground hover:bg-muted",
                  )}
                >
                  Failed ({failedCount})
                </button>
              </div>
            ) : null}
            {subStageCount > 0 ? (
              <button
                type="button"
                data-boop-touch=""
                onClick={toggleAllGroups}
                className="inline-flex min-h-6 items-center rounded-sm border border-input bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
              >
                {allExpanded ? "Collapse sub-stages" : "Expand sub-stages"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Waterfall container */}
      <div className="min-w-0 overflow-hidden rounded-md border border-border bg-card">
        {/* Shared time-axis header */}
        <div
          className={cn(
            WATERFALL_GRID,
            "border-b border-border bg-muted/40 px-2.5 py-2 text-[11px] font-medium tracking-wider text-muted-foreground uppercase sm:px-3",
          )}
        >
          <div>Stage</div>
          <div className="relative h-4">
            {ticks.map((t) => (
              <span
                key={t.f}
                data-testid="stage-axis-tick"
                className={cn(
                  "font-mono font-normal tracking-normal normal-case tabular-nums text-muted-foreground",
                  t.f > 0 && t.f < 1 ? "hidden sm:inline" : undefined,
                )}
                style={{
                  position: "absolute",
                  left: `${t.f * 100}%`,
                  transform:
                    t.f === 0 ? "none" : t.f === 1 ? "translateX(-100%)" : "translateX(-50%)",
                  fontSize: "var(--boop-font-size-2xs)",
                  whiteSpace: "nowrap",
                }}
              >
                {t.label}
              </span>
            ))}
          </div>
          <div className="hidden text-right sm:block">Duration</div>
          <div className="text-right">Status</div>
        </div>

        {/* Rows */}
        {visibleGroups.map((group) => {
          const gKey = groupKey(group.stage);
          const failedChildCount = group.children.filter(
            (child) => stageStatusLabel(child) === "failed",
          ).length;
          const isExpanded =
            failedOnly || (expandedOverrides[gKey] ?? defaultChildExpanded(group.children));
          const childrenToRender = failedOnly
            ? group.children.filter((child) => stageStatusLabel(child) === "failed")
            : group.children;

          return (
            <Fragment key={group.stage.id ?? gKey}>
              <StageWaterfallRow
                stage={group.stage}
                isNested={false}
                childCount={group.children.length}
                failedChildCount={failedChildCount}
                isExpanded={isExpanded}
                onToggleExpand={
                  group.children.length > 0
                    ? () =>
                        setExpandedOverrides((prev) => ({
                          ...prev,
                          [gKey]: !isExpanded,
                        }))
                    : undefined
                }
                t0={t0}
                t1={t1}
                span={span}
                artifacts={artifacts}
                telemetry={telemetry}
                events={events}
                runActive={runActive}
                showArtifacts={showArtifacts}
                showTelemetry={showTelemetry}
                showMeta={showMeta}
              />
              {isExpanded
                ? childrenToRender.map((child) => (
                    <StageWaterfallRow
                      key={child.id ?? groupKey(child)}
                      stage={child}
                      isNested
                      childCount={0}
                      failedChildCount={0}
                      isExpanded={false}
                      t0={t0}
                      t1={t1}
                      span={span}
                      artifacts={artifacts}
                      telemetry={telemetry}
                      events={events}
                      runActive={runActive}
                      showArtifacts={showArtifacts}
                      showTelemetry={showTelemetry}
                      showMeta={showMeta}
                    />
                  ))
                : null}
            </Fragment>
          );
        })}
      </div>

      {unmatchedEvents.length > 0 ? (
        <div className="mt-4 flex flex-col gap-2 rounded-md border border-border bg-card p-3">
          <p className="m-0 text-xs font-medium text-muted-foreground">Other recorded activity</p>
          <ExecutionTrace
            events={unmatchedEvents}
            artifacts={showArtifacts ? artifacts : []}
            runActive={runActive}
            includeStages
          />
        </div>
      ) : null}
    </Trace>
  );
}
