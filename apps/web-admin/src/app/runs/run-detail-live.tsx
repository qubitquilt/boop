"use client";

import type { AdminRunWithDiagnostics } from "@boop/api-client/admin";
import { useEffect, useState } from "react";
import {
  LiveToggle,
  Surface,
  SurfaceHeaderTitle,
  Tabs,
  deadlineExceededCopy,
  isLiveRunState,
  resolveRunDeadlineMs,
  runStatusPollIntervalMs,
  toRunLiveState,
  useLivePause,
  type RunLiveState,
} from "@boop/ui";
import { usePolling } from "../../lib/use-polling";
import { RunHeader, StagesPanel, TelemetryPanel, fmtDuration, runDurationMs } from "./run-detail";
import { ArtifactsTab } from "./artifacts-tab";
import { RunLogViewer } from "./run-log-viewer";
import { RunControls } from "./run-controls";

// BOOP-139 / #1050: the live run detail. Polls across queued, parked,
// and running at state-adaptive intervals (5s running, 15s queued, 30s
// parked) up to the run-derived deadline, and stops immediately on any
// terminal state. A visible "Live" toggle pauses/resumes polling
// (WCAG 2.2.2) and persists across tab switches.

type TabKey = "overview" | "stages" | "telemetry" | "artifacts" | "log";

const TABS: { key: TabKey; label: string }[] = [
  { key: "overview", label: "Overview" },
  { key: "stages", label: "Stages" },
  { key: "telemetry", label: "Telemetry" },
  { key: "artifacts", label: "Artifacts" },
  { key: "log", label: "Log" },
];

function logSubtitle(liveState: RunLiveState): string {
  switch (liveState) {
    case "running":
      return "Live output from the running Job";
    case "queued":
      return "Waiting for the run to start";
    case "parked":
      return "Run is parked — waiting to resume";
    case "terminal":
      return "Persisted run.jsonl artifact";
  }
}

export function RunDetailLive({ initial }: { initial: AdminRunWithDiagnostics }) {
  const [run, setRun] = useState<AdminRunWithDiagnostics>(initial);
  const [tab, setTab] = useState<TabKey>("overview");

  const liveState = toRunLiveState(run.status);
  const [wasLive, setWasLive] = useState<boolean>(() => isLiveRunState(toRunLiveState(initial.status)));
  useEffect(() => {
    if (isLiveRunState(liveState)) setWasLive(true);
  }, [liveState]);

  const { paused, togglePaused } = useLivePause(run.id);

  const pollIntervalMs = runStatusPollIntervalMs(liveState);
  const path =
    isLiveRunState(liveState) && !paused
      ? `/api/admin/runs/${encodeURIComponent(run.id)}`
      : null;
  const deadlineAt = resolveRunDeadlineMs({
    liveState,
    startedAt: run.started_at,
    enqueuedAt: run.enqueued_at,
  });

  const polled = usePolling<AdminRunWithDiagnostics>(path, {
    intervalMs: pollIntervalMs ?? 5000,
    deadlineAt,
    paused,
  });

  useEffect(() => {
    if (polled.data) setRun(polled.data);
  }, [polled.data]);

  const duration = runDurationMs(run);

  return (
    <div
      className="m-0 flex flex-col gap-6 p-[var(--boop-gutter)]"
    >
      {polled.error ? (
        <p role="status" className="text-xs text-destructive">
          Live refresh failed: {polled.error}
        </p>
      ) : null}
      {polled.deadlineExceeded ? (
        <p
          role="status"
          data-testid="run-live-deadline"
          className="text-xs text-muted-foreground"
        >
          {deadlineExceededCopy(liveState)}
        </p>
      ) : null}
      <RunHeader
        run={run}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {wasLive ? (
              <LiveToggle
                liveState={liveState}
                paused={paused}
                onToggle={togglePaused}
                deadlineExceeded={polled.deadlineExceeded}
              />
            ) : null}
            <RunControls run={run} onChanged={() => {}} />
          </div>
        }
      />
      <Tabs tabs={TABS} activeKey={tab} onChange={(k) => setTab(k as TabKey)} />
      {/* BOOP-478: the panel id the Tabs bar's aria-controls points at. */}
      <div id={`boop-tabpanel-${tab}`} role="tabpanel" aria-labelledby={`boop-tab-${tab}`}>
        {tab === "overview" ? (
          <OverviewPanel run={run} duration={duration} onOpenStages={() => setTab("stages")} />
        ) : null}
        {tab === "stages" ? <StagesPanel run={run} paused={paused} /> : null}
        {tab === "telemetry" ? <TelemetryPanel run={run} /> : null}
        {tab === "artifacts" ? <ArtifactsTab runID={run.id} artifacts={run.artifacts} /> : null}
        {tab === "log" ? (
          <Surface
            header={
              <SurfaceHeaderTitle
                title="Run log"
                subtitle={logSubtitle(liveState)}
              />
            }
          >
            <RunLogViewer runId={run.id} liveState={liveState} paused={paused} />
          </Surface>
        ) : null}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs tracking-wider text-muted-foreground uppercase">
        {label}
      </span>
      <span className="text-[15px] font-medium tabular-nums">{value}</span>
    </div>
  );
}

function OverviewPanel({
  run,
  duration,
  onOpenStages,
}: {
  run: AdminRunWithDiagnostics;
  duration: number | null;
  onOpenStages: () => void;
}) {
  const t = run.telemetry;
  return (
    <Surface header={<SurfaceHeaderTitle title="Overview" subtitle="A run at a glance" />}>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,160px),1fr))] gap-6">
        <Stat label="Duration" value={duration != null ? fmtDuration(duration) : "—"} />
        <Stat label="Model" value={t?.model ?? "—"} />
        <Stat label="Cost" value={t ? `$${t.cost_usd.toFixed(4)}` : "—"} />
        <Stat label="Tokens in" value={t ? t.input_tokens.toLocaleString() : "—"} />
        <Stat label="Tokens out" value={t ? t.output_tokens.toLocaleString() : "—"} />
        <Stat label="Steps" value={t ? String(t.step_count) : "—"} />
        <Stat label="Stages" value={String(run.stages.length)} />
        <Stat label="Artifacts" value={String(run.artifacts.length)} />
        <Stat label="Attempt" value={run.parent_run_id ? "re-run" : "original"} />
      </div>
      {run.failure_class || run.error ? (
        <div className="mt-6 rounded-sm border border-tier-blocking-border px-4 py-2 text-sm">
          <strong>{run.failure_class || "failure"}</strong>
          {run.error ? (
            <div className="font-mono text-xs whitespace-pre-wrap">
              {run.error}
            </div>
          ) : null}
          <button
            type="button"
            onClick={onOpenStages}
            className="mt-2 cursor-pointer border-0 bg-transparent p-0 text-xs text-primary hover:underline"
          >
            Open the stage waterfall →
          </button>
        </div>
      ) : null}
    </Surface>
  );
}
