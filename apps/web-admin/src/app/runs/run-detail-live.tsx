"use client";

import type { AdminRunWithDiagnostics } from "@boop/api-client/admin";
import { useEffect, useState } from "react";
import { Surface, SurfaceHeaderTitle, Tabs } from "@boop/ui";
import { usePolling } from "../../lib/use-polling";
import { RunHeader, StagesPanel, TelemetryPanel, fmtDuration, runDurationMs } from "./run-detail";
import { ArtifactsTab } from "./artifacts-tab";
import { RunLogViewer } from "./run-log-viewer";
import { RunControls } from "./run-controls";

// BOOP-139: the live run detail. While the run is pending/running,
// usePolling refreshes every 5s — the waterfall grows, cost ticks up,
// and a stale heartbeat renders the "stalled?" badge linking to
// /system. On the terminal transition polling stops and the log
// source swaps to the persisted artifact.
//
// The page is tabbed: a single scroll of six panels was too much for
// one view, so the run's identity + controls float above the tabs and
// the panels live behind them.

type TabKey = "overview" | "stages" | "telemetry" | "artifacts" | "log";

const TABS: { key: TabKey; label: string }[] = [
  { key: "overview", label: "Overview" },
  { key: "stages", label: "Stages" },
  { key: "telemetry", label: "Telemetry" },
  { key: "artifacts", label: "Artifacts" },
  { key: "log", label: "Log" },
];

export function RunDetailLive({ initial }: { initial: AdminRunWithDiagnostics }) {
  const running = initial.status === "running" || initial.status === "pending";
  const path = running ? `/api/admin/runs/${encodeURIComponent(initial.id)}` : null;
  const polled = usePolling<AdminRunWithDiagnostics>(path, { intervalMs: 5000, maxMs: 45 * 60_000 });
  const [run, setRun] = useState<AdminRunWithDiagnostics>(initial);
  const [tab, setTab] = useState<TabKey>("overview");
  useEffect(() => {
    if (polled.data) setRun(polled.data);
  }, [polled.data]);

  const stillRunning = run.status === "running" || run.status === "pending";
  const duration = runDurationMs(run);

  return (
    <div
      className="m-0 flex flex-col gap-6 p-[var(--boop-gutter)]"
    >
      {polled.error ? (
        <p className="text-xs text-destructive">
          Live refresh failed: {polled.error}
        </p>
      ) : null}
      <RunHeader run={run} actions={<RunControls run={run} onChanged={() => {}} />} />
      <Tabs tabs={TABS} activeKey={tab} onChange={(k) => setTab(k as TabKey)} />
      {/* BOOP-478: the panel id the Tabs bar's aria-controls points at. */}
      <div id={`boop-tabpanel-${tab}`} role="tabpanel" aria-labelledby={`boop-tab-${tab}`}>
        {tab === "overview" ? (
          <OverviewPanel run={run} duration={duration} onOpenStages={() => setTab("stages")} />
        ) : null}
        {tab === "stages" ? <StagesPanel run={run} /> : null}
        {tab === "telemetry" ? <TelemetryPanel run={run} /> : null}
        {tab === "artifacts" ? <ArtifactsTab runID={run.id} artifacts={run.artifacts} /> : null}
        {tab === "log" ? (
          <Surface
            header={
              <SurfaceHeaderTitle
                title="Run log"
                subtitle={stillRunning ? "Live output from the running Job" : "Persisted run.jsonl artifact"}
              />
            }
          >
            <RunLogViewer runId={run.id} running={stillRunning} />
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
