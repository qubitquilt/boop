import type { ReactNode } from "react";
import { CircleAlertIcon, CircleCheckIcon, CircleHelpIcon, LoaderCircleIcon } from "lucide-react";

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
import { ExecutionTrace, type ExecutionEvent } from "./execution-trace";
import { liveStateStatusCopy, type RunLiveState } from "./live-state";

/**
 * The stage timeline: the one rendering of a run's stages that both
 * consoles use.
 *
 * BOOP-374 (admin) and BOOP-375 (tenant) ask for the same thing on
 * two surfaces, and the contract says they match. A shared component
 * is the only way to make "they match" true by construction rather
 * than by review: the admin console and the tenant console render the
 * same rows, with the same status, the same duration, the same
 * artifacts, and the same telemetry.
 *
 * The rows sit on one shared time axis, so the chart and the list are
 * the same thing: one stage, one bar, one row. The admin console
 * used to draw the waterfall and then draw the same stages again
 * below it - the same seven stages, twice, on one screen.
 *
 * The component takes plain data, not the generated API types, so the
 * admin projection (AdminRunWithDiagnostics) and the tenant
 * projection (TenantRun) can both feed it without a cast.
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
 * say "passed" beside a hatched "open" bar: the three used to derive
 * it three ways, and a stage the runner reported as passed but that
 * nothing stamped an end for landed in the middle.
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

/**
 * The stage's artifacts: the ones the stage link names. A run-level
 * artifact (no stage) belongs to the run, not to a stage.
 */
function artifactsFor(
  stage: StageTimelineStage,
  artifacts: StageTimelineArtifact[],
): StageTimelineArtifact[] {
  // Only the artifacts the stage produced, matched on the stage name
  // AND its scope: a sub-stage shares its name with a macro stage,
  // and matching on the name alone would give both rows the
  // sub-stage's artifacts. The run-level ones (the diff, the summary, the run
  // log) belong to the run, and showing them on every stage says
  // each stage produced them.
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
            className="flex flex-col gap-1 text-sm text-muted-foreground"
          >
            <p className="m-0 font-medium text-foreground">{waitingNotice.heading}</p>
            {waitingNotice.detail ? <p className="m-0 text-xs">{waitingNotice.detail}</p> : null}
          </div>
        ) : (
          <p data-testid="stage-timeline-empty">No stage rows recorded for this run.</p>
        )}
        <ExecutionTrace events={events} artifacts={showArtifacts ? artifacts : []} runActive={runActive} includeStages />
      </div>
    );
  }
  const stageKeys = new Set(stages.map((stage) => JSON.stringify([stage.scope ?? "", stage.stage])));
  const unmatchedEvents = events.filter((event) => !stageKeys.has(JSON.stringify([event.scope ?? "", event.stage])));
  const runStart = Date.parse(startedAt);
  // A run that has not ended is scaled to now, so the stage in
  // flight has a bar instead of an empty column.
  const runEnd = endedAt ? Date.parse(endedAt) : now ?? Date.now();

  // The scale. The axis spans the run *and* every stage, so a stage
  // that starts outside the run's own stamps still has a bar, and the
  // floor keeps a run whose stamps land in the same millisecond from
  // collapsing the axis: without it the ticks all read "0ms" and
  // every bar is zero-width.
  const stageStarts = stages
    .map((s) => Date.parse(s.started_at))
    .filter((n) => !Number.isNaN(n));
  const anchors = [runStart, ...stageStarts].filter((n) => !Number.isNaN(n));
  const t0 = anchors.length ? Math.min(...anchors) : 0;
  const t1 = Math.max(Number.isNaN(runEnd) ? t0 : runEnd, t0);
  const span = Math.max(1, t1 - t0);

  // The axis: elapsed-time ticks on the same origin the bars use, so
  // the reader can size a stage without arithmetic. It shares the
  // rows' grid template, which is what keeps a tick above the bar it
  // measures.
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => ({
    f,
    label: fmtDuration(Math.round(span * f)),
  }));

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
      <div
        className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_calc(var(--boop-spacing-2xl)*2)] gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,4fr)_calc(var(--boop-spacing-2xl)*3)]"
        style={{ alignItems: "end", height: 18, marginBottom: 4 }}
      >
        <div />
        <div style={{ position: "relative" }}>
          {ticks.map((t) => (
            <span
              key={t.f}
              data-testid="stage-axis-tick"
              className={t.f > 0 && t.f < 1 ? "hidden sm:inline" : undefined}
              style={{
                position: "absolute",
                left: `${t.f * 100}%`,
                transform:
                  t.f === 0 ? "none" : t.f === 1 ? "translateX(-100%)" : "translateX(-50%)",
                fontSize: "var(--boop-font-size-2xs)",
                color: "var(--boop-fg-faint)",
                whiteSpace: "nowrap",
              }}
            >
              {t.label}
            </span>
          ))}
        </div>
        <div />
      </div>
      {stages.map((stage) => {
        const status = stageStatusLabel(stage);
        const state = stageState(stage);
        const ms = stageMs(stage);
        const start = Date.parse(stage.started_at);
        const left = Number.isNaN(start) ? 0 : (start - t0) / span;
        // A stage that has not ended has no duration yet, but it has
        // a width: the time from its start to the end of the axis,
        // which for a run that is still open is now. Without this the
        // stage in flight drew a zero-width bar, which is the empty
        // column the scale was supposed to remove.
        //
        // A terminal stage (passed/failed) that ended without a stamped
        // end time has no known duration: we cannot measure it against
        // Date.now() and produce a bar that keeps growing. It gets no
        // bar rather than a bar that lies about its length.
        const terminal = isTerminalStage(stage);
        const stageEnd = stage.ended_at
          ? Date.parse(stage.ended_at)
          : terminal
            ? Number.NaN
            : t1;
        const elapsed =
          Number.isNaN(start) || Number.isNaN(stageEnd) ? null : Math.max(0, stageEnd - start);
        const width = elapsed !== null ? elapsed / span : 0;
        // The receiver's stamped duration is the truth for a stage
        // that ended; the elapsed time is the truth for one that has
        // not. A terminal stage with no known end has no duration.
        const duration = ms ?? (terminal ? null : elapsed);
        // Derived state the row and the bar both read - derived once so
        // a status-vocabulary change threads through one place.
        const stageDerived = { terminal, stageEnd, elapsed, width, duration };
        // The tooltip reads the same state the bar does, so a closed
        // stage never says "open".
        const tooltip =
          state === "open" ? "open" : stageDerived.duration !== null ? fmtDuration(stageDerived.duration) : status;
        const stageArtifacts = artifactsFor(stage, artifacts);
        const stageTelemetry = telemetryFor(stage, telemetry);
        const stageEvents = events.filter((event) => event.stage === stage.stage && (event.scope ?? "") === (stage.scope ?? ""));
        const cost = stageTelemetry.reduce((sum, row) => sum + (row.cost_usd || 0), 0);
        const tokens = stageTelemetry.reduce(
          (sum, row) => sum + (row.input_tokens || 0) + (row.output_tokens || 0),
          0,
        );
        return (
          <div
            key={stage.id ?? `${stage.scope ?? ""}/${stage.stage}`}
            data-testid={`stage-row-${stage.stage}`}
            data-stage-status={status}
            className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_calc(var(--boop-spacing-2xl)*2)] gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,4fr)_calc(var(--boop-spacing-2xl)*3)]"
            style={{
              alignItems: "center",
              padding: "calc(var(--boop-spacing-sm) * 0.75) 0",
              borderBottom: "1px solid var(--boop-border-soft)",
            }}
          >
            <div style={{ minWidth: 0 }}>
              <TraceLine
                status={status === "failed" ? "error" : status === "running" || status === "retrying" ? "running" : undefined}
                className="w-full text-xs"
              >
                <TraceIcon style={{ color: statusColor(status) }}>
                  {status === "passed" ? (
                    <CircleCheckIcon />
                  ) : status === "failed" ? (
                    <CircleAlertIcon />
                  ) : status === "running" || status === "retrying" ? (
                    <LoaderCircleIcon className="motion-safe:animate-spin" />
                  ) : (
                    <CircleHelpIcon />
                  )}
                </TraceIcon>
                <TraceTitle className="whitespace-normal break-words sm:truncate">{stage.scope ? `${stage.scope} · ${stage.stage}` : stage.stage}</TraceTitle>
              </TraceLine>
            </div>
            <div style={{ position: "relative", height: 14, background: "var(--boop-border-soft)" }}>
              {/* Quarter gridlines behind the bars. */}
              {[25, 50, 75].map((g) => (
                <span
                  key={g}
                  aria-hidden
                  style={{
                    position: "absolute",
                    left: `${g}%`,
                    top: 0,
                    bottom: 0,
                    width: 1,
                    background: "var(--boop-border)",
                    opacity: 0.5,
                  }}
                />
              ))}
              <div
                data-testid={`stage-bar-${stage.stage}`}
                title={`${stage.stage} · ${tooltip}`}
                style={{
                  position: "absolute",
                  left: `${Math.max(0, Math.min(1, left)) * 100}%`,
                  width: `${Math.max(0, Math.min(1, stageDerived.width)) * 100}%`,
                  height: "100%",
                  // An open stage is hatched: with a stale heartbeat
                  // that hatch is the stuck signal.
                  background:
                    state === "open"
                      ? "repeating-linear-gradient(45deg, var(--boop-border), var(--boop-border) var(--boop-spacing-xs), transparent var(--boop-spacing-xs), transparent var(--boop-spacing-sm))"
                      : statusColor(status),
                  // A closed bar fades with its share of the run, so
                  // the dominant stage reads at a glance.
                  opacity: state === "open" ? 1 : 0.35 + Math.min(0.65, stageDerived.width),
                  border: state === "open" ? "1px solid var(--boop-border)" : undefined,
                }}
              />
            </div>
            <div style={{ fontSize: 12, textAlign: "right", color: statusColor(status) }}>
              {status}
              {typeof stage.attempts === "number" && stage.attempts > 1
                ? ` · ${stage.attempts} attempts`
                : ""}
            </div>
            {showArtifacts && stageArtifacts.length > 0 ? (
              <div
                data-testid={`stage-artifacts-${stage.stage}`}
                style={{ gridColumn: "2 / 4", fontSize: 11, color: "var(--boop-fg-faint)" }}
              >
                {stageArtifacts.map((a) => a.kind).join(", ")}
              </div>
            ) : null}
            {showTelemetry && stageTelemetry.length > 0 ? (
              <div
                data-testid={`stage-telemetry-${stage.stage}`}
                style={{ gridColumn: "2 / 4", fontSize: 11, color: "var(--boop-fg-faint)" }}
              >
                {stageTelemetry.length} lens rows · {tokens} tokens · ${cost.toFixed(4)}
              </div>
            ) : null}
            {stageEvents.some((event) => event.kind !== "stage") ? (
              <div className="col-span-full ms-4 pb-2">
                <ExecutionTrace events={stageEvents} artifacts={showArtifacts ? stageArtifacts : []} runActive={runActive} />
              </div>
            ) : null}
            {showMeta && stage.meta ? (
              <div data-testid={`stage-meta-${stage.stage}`} style={{ gridColumn: "2 / 4" }}>
                <TraceCollapsible>
                  <TraceCollapsibleTrigger>
                    <TraceLine className="text-xs">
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
        );
      })}
      {unmatchedEvents.length > 0 ? (
        <div className="mt-3 flex flex-col gap-2">
          <p className="m-0 text-xs text-muted-foreground">Other recorded activity</p>
          <ExecutionTrace events={unmatchedEvents} artifacts={showArtifacts ? artifacts : []} runActive={runActive} includeStages />
        </div>
      ) : null}
    </Trace>
  );
}
