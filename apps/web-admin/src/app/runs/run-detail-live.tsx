"use client";

import type { AdminRunWithDiagnostics } from "@boop/api-client/admin";
import { useEffect, useState } from "react";
import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import { usePolling } from "../../lib/use-polling";
import { RunDetailSections } from "./run-detail";
import { RunLogViewer } from "./run-log-viewer";

// BOOP-390: the live run detail. While the run is
// pending/running, usePolling refreshes the run detail every
// 5s — the stage waterfall grows, cost ticks up, and a stale
// heartbeat (older than 90s; the runner beats every 30s,
// QUB-109) renders the "stalled?" badge linking to /system
// (the operator path is "one bad run" -> "are there others?").
// On the transition to terminal, polling stops and the log
// source swaps to the persisted artifact.

export function RunDetailLive({ initial }: { initial: AdminRunWithDiagnostics }) {
  const running = initial.status === "running" || initial.status === "pending";
  const path = running ? `/api/admin/runs/${encodeURIComponent(initial.id)}` : null;
  const polled = usePolling<AdminRunWithDiagnostics>(path, { intervalMs: 5000, maxMs: 45 * 60_000 });
  // The polled snapshot wins once it has arrived; the
  // server-rendered snapshot is the first paint.
  const [run, setRun] = useState<AdminRunWithDiagnostics>(initial);
  useEffect(() => {
    if (polled.data) setRun(polled.data);
  }, [polled.data]);

  const stillRunning = run.status === "running" || run.status === "pending";

  return (
    <div
      style={{
        padding: "var(--boop-gutter)",
        maxWidth: 1280,
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-xl)",
      }}
    >
      <RunDetailSections run={run} polledError={polled.error} />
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
    </div>
  );
}
