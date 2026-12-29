"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { TenantRun } from "@boop/api-client/tenant";
import {
  CheckIcon,
  CircleIcon,
  ClockIcon,
  LiveToggle,
  LoaderCircleIcon,
  MinusIcon,
  XIcon,
  cn,
  deadlineExceededCopy,
  isLiveRunState,
  liveStateStatusCopy,
  toRunLiveState,
  useLivePause,
  useRunLifecycle,
  useRunStatusPolling,
  type StageTimelineStage,
} from "@boop/ui";
import { fmtDuration } from "@boop/ui/lib/duration";
import {
  buildTenantTimelineSummary,
  type TenantPhaseState,
  type TenantTimelineSummary,
} from "./_tenant-phases";

export type TimelineViewProps = {
  runId: string;
  runUrl: string;
  lifecycleUrl?: string;
  initialStatus: TenantRun["status"];
  initialStages: StageTimelineStage[];
  startedAt?: string;
  enqueuedAt?: string;
  endedAt?: string;
  durationMs?: number;
  waitingOn?: string;
  deadlineAt?: string | number | null;
  activeDeadlineSeconds?: number | null;
  timeoutMs?: number | null;
};

function phaseStateLabel(state: TenantPhaseState): string {
  switch (state) {
    case "completed":
      return "Completed";
    case "current":
      return "In progress";
    case "failed":
      return "Failed";
    case "canceled":
      return "Canceled";
    case "skipped":
      return "Skipped";
    case "pending":
      return "Waiting";
  }
}

function phaseNodeClass(state: TenantPhaseState): string {
  switch (state) {
    case "completed":
      return "border-status-succeeded-fg/40 bg-status-succeeded-bg text-status-succeeded-fg";
    case "current":
      return "border-status-running-fg bg-status-running-bg text-status-running-fg ring-2 ring-status-running-fg/20";
    case "failed":
      return "border-status-failed-fg/40 bg-status-failed-bg text-status-failed-fg";
    case "canceled":
      return "border-border bg-status-canceled-bg text-status-canceled-fg";
    case "skipped":
    case "pending":
      return "border-border bg-muted text-muted-foreground";
  }
}

function phaseStatusTextClass(state: TenantPhaseState): string {
  switch (state) {
    case "completed":
      return "text-status-succeeded-fg";
    case "current":
      return "text-status-running-fg";
    case "failed":
      return "text-status-failed-fg";
    case "canceled":
      return "text-status-canceled-fg";
    case "skipped":
    case "pending":
      return "text-muted-foreground";
  }
}

function phaseIcon(state: TenantPhaseState): ReactNode {
  switch (state) {
    case "completed":
      return <CheckIcon className="size-3.5" aria-hidden="true" />;
    case "current":
      return (
        <LoaderCircleIcon
          className="size-3.5 motion-safe:animate-spin"
          aria-hidden="true"
        />
      );
    case "failed":
      return <XIcon className="size-3.5" aria-hidden="true" />;
    case "canceled":
    case "skipped":
      return <MinusIcon className="size-3.5" aria-hidden="true" />;
    case "pending":
      return <CircleIcon className="size-2.5" aria-hidden="true" />;
  }
}

function summaryBarClass(tone: TenantTimelineSummary["tone"]): string {
  switch (tone) {
    case "succeeded":
      return "bg-status-succeeded-fg";
    case "running":
      return "bg-status-running-fg";
    case "failed":
      return "bg-status-failed-fg";
    case "canceled":
      return "bg-status-canceled-fg";
    case "waiting":
      return "bg-status-pending-fg";
  }
}

function summaryIcon(tone: TenantTimelineSummary["tone"]): ReactNode {
  switch (tone) {
    case "succeeded":
      return (
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-status-succeeded-fg/40 bg-status-succeeded-bg text-status-succeeded-fg">
          <CheckIcon className="size-4" aria-hidden="true" />
        </span>
      );
    case "running":
      return (
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-status-running-fg/40 bg-status-running-bg text-status-running-fg">
          <LoaderCircleIcon className="size-4 motion-safe:animate-spin" aria-hidden="true" />
        </span>
      );
    case "failed":
      return (
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-status-failed-fg/40 bg-status-failed-bg text-status-failed-fg">
          <XIcon className="size-4" aria-hidden="true" />
        </span>
      );
    case "canceled":
      return (
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-status-canceled-bg text-status-canceled-fg">
          <MinusIcon className="size-4" aria-hidden="true" />
        </span>
      );
    case "waiting":
      return (
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-muted-foreground">
          <ClockIcon className="size-4" aria-hidden="true" />
        </span>
      );
  }
}

/**
 * Tenant-facing generalized timeline view.
 *
 * Maps raw run status, lifecycle timestamps, and stages into a small set of
 * friendly review phases (Queued, Preparing, Analyzing, Summarizing & posting,
 * Completed) without fetching execution events, span details, model reasoning,
 * or tool I/O. Those operator diagnostics remain in the admin console.
 */
export function TimelineView({
  runId,
  runUrl,
  lifecycleUrl,
  initialStatus,
  initialStages,
  startedAt: initialStartedAt,
  enqueuedAt: initialEnqueuedAt,
  endedAt: initialEndedAt,
  durationMs: initialDurationMs,
  waitingOn,
  deadlineAt,
  activeDeadlineSeconds,
  timeoutMs,
}: TimelineViewProps) {
  const [status, setStatus] = useState<string>(initialStatus);
  const [stages, setStages] = useState<StageTimelineStage[]>(initialStages);
  const [startedAt, setStartedAt] = useState<string | undefined>(initialStartedAt);
  const [enqueuedAt, setEnqueuedAt] = useState<string | undefined>(initialEnqueuedAt);
  const [endedAt, setEndedAt] = useState<string | undefined>(initialEndedAt);
  const [durationMs, setDurationMs] = useState<number | undefined>(initialDurationMs);
  const [now, setNow] = useState<number | null>(null);

  const liveState = toRunLiveState(status);
  const [wasLive, setWasLive] = useState<boolean>(() =>
    isLiveRunState(toRunLiveState(initialStatus)),
  );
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
    setNow(Date.now());
    setStatus(next.status);
    if (next.stages) setStages(next.stages);
    if (next.started_at !== undefined) setStartedAt(next.started_at);
    if (next.enqueued_at !== undefined) setEnqueuedAt(next.enqueued_at);
    if (next.ended_at !== undefined) setEndedAt(next.ended_at);
    if (next.duration_ms !== undefined) setDurationMs(next.duration_ms);
  }, [runPoll.data]);

  const lifecycle = useRunLifecycle(lifecycleUrl, status);

  const deadlineExceeded = runPoll.deadlineExceeded;
  const waitingNotice = liveStateStatusCopy(liveState, { enqueuedAt, waitingOn, now });

  const summary = useMemo(
    () =>
      buildTenantTimelineSummary({
        status,
        stages,
        waypoints: lifecycle.waypoints,
        startedAt,
        enqueuedAt,
        endedAt,
        durationMs,
        now,
      }),
    [status, stages, lifecycle.waypoints, startedAt, enqueuedAt, endedAt, durationMs, now],
  );

  const activePhaseIndex = useMemo(
    () => summary.phases.findIndex((p) => p.state === "current"),
    [summary.phases],
  );
  const currentPhaseIndex =
    activePhaseIndex >= 0 ? activePhaseIndex : summary.phases.length - 1;

  const maxWorkDurationMs = useMemo(() => {
    let max = 0;
    for (const phase of summary.phases) {
      if (phase.key === "queued" || phase.key === "completed") continue;
      if (phase.durationMs !== null && phase.durationMs > max) {
        max = phase.durationMs;
      }
    }
    return max;
  }, [summary.phases]);

  return (
    <div className="flex min-w-0 flex-col gap-5" data-testid="tenant-timeline">
      {/* Summary progress card */}
      <div
        data-testid="tenant-timeline-summary"
        className="flex flex-col gap-3 rounded-md border border-border bg-muted/20 p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {summaryIcon(summary.tone)}
            <div className="min-w-0">
              <p className="m-0 text-sm font-semibold text-foreground">
                {summary.headline}
              </p>
              <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                {summary.subline}
              </p>
            </div>
          </div>
          {wasLive ? (
            <LiveToggle
              liveState={liveState}
              paused={paused}
              onToggle={togglePaused}
              deadlineExceeded={deadlineExceeded}
            />
          ) : null}
        </div>
        <div
          role="progressbar"
          aria-valuenow={summary.progressPercent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Review progress"
          className="h-1.5 w-full overflow-hidden rounded-sm bg-border/80"
        >
          <div
            className={cn(
              "h-full transition-all duration-300",
              summaryBarClass(summary.tone),
            )}
            style={{ width: `${summary.progressPercent}%` }}
          />
        </div>
      </div>

      {/* Notices */}
      {runPoll.error ? (
        <p role="status" className="m-0 text-xs text-muted-foreground">
          Timeline updates unavailable: {runPoll.error}
        </p>
      ) : null}
      {deadlineExceeded ? (
        <p
          role="status"
          data-testid="timeline-deadline"
          className="m-0 text-xs text-muted-foreground"
        >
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
          {waitingNotice.detail ? (
            <p className="m-0 mt-0.5 text-xs">{waitingNotice.detail}</p>
          ) : null}
        </div>
      ) : null}

      {/* Generalized vertical phase stepper */}
      <ol
        data-testid="tenant-phase-list"
        className="m-0 flex list-none flex-col p-0"
      >
        {summary.phases.map((phase, index) => {
          const isLast = index === summary.phases.length - 1;
          const isWorkPhase = phase.key !== "queued" && phase.key !== "completed";
          const sharePct =
            isWorkPhase && phase.durationMs !== null && maxWorkDurationMs > 0
              ? Math.max(4, Math.round((phase.durationMs / maxWorkDurationMs) * 100))
              : null;

          return (
            <li
              key={phase.key}
              data-testid={`tenant-phase-${phase.key}`}
              data-phase-state={phase.state}
              aria-current={index === currentPhaseIndex ? "step" : undefined}
              className="flex min-w-0 gap-3"
            >
              {/* Node + vertical connector */}
              <div className="flex shrink-0 flex-col items-center">
                <span
                  className={cn(
                    "flex size-7 shrink-0 items-center justify-center rounded-full border",
                    phaseNodeClass(phase.state),
                  )}
                >
                  {phaseIcon(phase.state)}
                </span>
                {!isLast ? (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "w-px flex-1",
                      phase.state === "completed"
                        ? "bg-status-succeeded-fg/40"
                        : "bg-border",
                    )}
                  />
                ) : null}
              </div>

              {/* Phase copy + duration */}
              <div
                className={cn(
                  "flex min-w-0 flex-1 flex-col gap-2 pt-0.5 sm:flex-row sm:items-start sm:justify-between",
                  isLast ? "pb-0" : "pb-5",
                )}
              >
                <div className="min-w-0">
                  <p
                    className={cn(
                      "m-0 text-sm font-medium",
                      phase.state === "pending" || phase.state === "skipped"
                        ? "text-muted-foreground"
                        : "text-foreground",
                    )}
                  >
                    {phase.label}
                  </p>
                  <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                    {phase.description}
                  </p>
                </div>

                <div className="flex shrink-0 flex-row items-center gap-3 sm:flex-col sm:items-end sm:gap-1">
                  <span
                    className={cn(
                      "text-xs font-medium",
                      phaseStatusTextClass(phase.state),
                    )}
                  >
                    {phaseStateLabel(phase.state)}
                  </span>
                  {phase.durationMs !== null ? (
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">
                      {fmtDuration(phase.durationMs)}
                    </span>
                  ) : null}
                  {sharePct !== null ? (
                    <span
                      aria-hidden="true"
                      className="hidden h-1 w-20 overflow-hidden rounded-sm bg-border/60 sm:block"
                    >
                      <span
                        className={cn(
                          "block h-full",
                          phase.state === "failed"
                            ? "bg-status-failed-fg"
                            : phase.state === "current"
                              ? "bg-status-running-fg"
                              : "bg-status-succeeded-fg/70",
                        )}
                        style={{ width: `${sharePct}%` }}
                      />
                    </span>
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      {!isLiveRunState(liveState) &&
      !summary.hasStageData &&
      !waitingNotice &&
      !runPoll.error ? (
        <p className="m-0 border-t border-border/60 pt-3 text-xs text-muted-foreground">
          Detailed phase timing was not recorded for this review.
        </p>
      ) : null}
    </div>
  );
}
