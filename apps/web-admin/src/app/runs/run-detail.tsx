"use client";

import {
  CostTable,
  ProfileBadge,
  RunLifecycleStrip,
  RunStatusBadge,
  LiveStageTimeline,
  Surface,
  SurfaceHeaderTitle,
  Trace,
  TraceDescription,
  TraceLine,
  TraceTitle,
  toRunLiveState,
  useRunLifecycle,
} from "@boop/ui";
import type { AdminRunWithDiagnostics, components } from "@boop/api-client/admin";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { CostRow } from "@boop/ui";
import { fmtDuration } from "@boop/ui/lib/duration";
import type { ReactNode } from "react";
import { useNow } from "../../lib/use-now";
import { runExecutionStart, runStartTime } from "../../lib/run-time";

// The run detail's own re-export: the live wrapper formats the
// same durations this panel does.
export { fmtDuration };

// The run-detail presentational pieces. BOOP-133 defined the
// static snapshot, BOOP-139 made it live, BOOP-142/143 added the
// controls. The page is now tabbed (the live wrapper owns the tab
// plus polling); these are the panels it renders.

type LensTelemetryRow = components["schemas"]["LensTelemetryRow"];


// runDurationMs prefers the stamped duration_ms and falls back to
// ended_at - started_at. A run finalised before the receiver stamped
// ended_at has neither, so the caller also passes the last stage's
// end when it has one (see runEndMs).
export function runDurationMs(run: AdminRunWithDiagnostics): number | null {
  if (typeof run.duration_ms === "number" && run.duration_ms > 0) return run.duration_ms;
  const end = runEndMs(run);
  const start = runExecutionStart(run);
  if (end == null || !start) return null;
  const ms = end - new Date(start).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

// runEndMs is the run's end, falling back to the latest completed
// stage when ended_at is absent (legacy rows). Null while still in
// flight.
export function runEndMs(run: AdminRunWithDiagnostics): number | null {
  if (run.ended_at) return new Date(run.ended_at).getTime();
  const ends = run.stages
    .map((s) => (s.ended_at ? new Date(s.ended_at).getTime() : Number.NaN))
    .filter((n) => !Number.isNaN(n));
  if (ends.length === 0) return null;
  return Math.max(...ends);
}

function runningAge(startedAt: string | null, now: number | null): string {
  if (!startedAt) return "running";
  const started = new Date(startedAt).getTime();
  if (Number.isNaN(started) || now == null) return "running";
  return `running · ${fmtDuration(Math.max(0, now - started))}`;
}

export function navLink(router: ReturnType<typeof useRouter>, href: string, text: string) {
  return (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        router.push(href);
      }}
      className="text-primary underline-offset-4 hover:underline"
    >
      {text}
    </a>
  );
}

function MetaChip({ children }: { children: ReactNode }) {
  return (
    <span
      className="rounded-sm border px-2 py-0.5"
    >
      {children}
    </span>
  );
}

// RunHeader is the run's identity plus its operator controls. The
// controls ride here, not a panel at the bottom: the CTAs belong
// with the thing they act on, and the operator no longer scrolls
// past every panel to reach them.
export function RunHeader({
  run,
  actions,
}: {
  run: AdminRunWithDiagnostics;
  actions?: ReactNode;
}) {
  const router = useRouter();
  const now = useNow();
  const liveState = toRunLiveState(run.status);
  const running = liveState === "running";
  const staleHeartbeat =
    running &&
    now != null &&
    (!run.last_heartbeat_at || now - new Date(run.last_heartbeat_at).getTime() > 90_000);
  const duration = runDurationMs(run);
  const start = runExecutionStart(run);

  return (
    <div className="flex flex-col gap-3">
      <div>
        <Link href="/runs" className="text-sm text-primary underline-offset-4 hover:underline">
          ← Runs
        </Link>
      </div>
      <Surface
        header={
          <SurfaceHeaderTitle
            title={run.id}
            subtitle={`${run.owner}/${run.repo}#${run.pr_number} · ${run.commit_sha.slice(0, 7)}`}
          />
        }
        actions={actions}
      >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm sm:gap-x-6">
          <RunStatusBadge status={run.status} />
          <ProfileBadge profile={run.facet ?? "review"} />
          {run.tenant_id ? (
            navLink(router, `/tenants/${run.tenant_id}`, `tenant: ${run.tenant_id}`)
          ) : (
            <span className="text-muted-foreground">legacy run</span>
          )}
          <a
            href={`https://github.com/${run.owner}/${run.repo}/pull/${run.pr_number}`}
            target="_blank"
            rel="noreferrer"
            className="text-primary underline-offset-4 hover:underline"
          >
            PR #{run.pr_number}
          </a>
          <span>
            {start ? `started ${start.slice(0, 16).replace("T", " ")}` : "not started"}
          </span>
          <span>
            {run.ended_at
              ? `ended ${run.ended_at.slice(0, 16).replace("T", " ")}`
              : liveState === "running"
                ? "in flight"
                : liveState === "queued"
                  ? "queued"
                  : liveState === "parked"
                    ? "parked"
                    : "end not recorded"}
          </span>
          <span>
            {duration != null ? fmtDuration(duration) : running ? runningAge(start, now) : "—"}
          </span>
          {staleHeartbeat && (
            <a
              href="/system"
              data-testid="stale-heartbeat"
              onClick={(e) => {
                e.preventDefault();
                router.push("/system");
              }}
              className="rounded-sm border border-status-pending-fg px-2 py-0.5 text-xs text-status-pending-fg"
              title="No heartbeat for over 90s — the runner beats every 30s"
            >
              stalled?
            </a>
          )}
        </div>
        {(run.failure_class || run.error) && (
          <div className="rounded-sm border border-tier-blocking-border px-4 py-2 text-sm">
            <strong>{run.failure_class || "failure"}</strong>
            {run.error ? (
              <div className="font-mono text-xs whitespace-pre-wrap">
                {run.error}
              </div>
            ) : null}
          </div>
        )}
        {(run.parent_run_id || run.superseded_by_id) && (
          <div data-boop-break="" className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">Lineage:</span>
            {run.parent_run_id && (
              <MetaChip>
                parent {navLink(router, `/runs/${encodeURIComponent(run.parent_run_id)}`, run.parent_run_id)}
              </MetaChip>
            )}
            {run.superseded_by_id && (
              <MetaChip>
                superseded by{" "}
                {navLink(router, `/runs/${encodeURIComponent(run.superseded_by_id)}`, run.superseded_by_id)}
              </MetaChip>
            )}
          </div>
        )}
        {run.tenant_id && (
          <div className="text-sm">
            {navLink(router, `/tenants/${run.tenant_id}`, "Findings and feedback live on the tenant's run view")}
          </div>
        )}
      </div>
      </Surface>
    </div>
  );
}

// StagesPanel is the run's stage list. The waterfall chart and the
// stage rows are one component: the shared StageTimeline draws both,
// on one time axis, so the seven stages of a run are drawn once
// rather than once as a chart and again as a list.
export function StagesPanel({
  run,
  paused = false,
}: {
  run: AdminRunWithDiagnostics;
  paused?: boolean;
}) {
  const liveState = toRunLiveState(run.status);
  const now = useNow();
  const lifecycle = useRunLifecycle(
    `/api/admin/runs/${encodeURIComponent(run.id)}/lifecycle`,
    run.status,
  );
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Timeline"
          subtitle="Lifecycle waypoints and receiver-stamped stage waterfall"
        />
      }
    >
      <div className="flex flex-col gap-6">
        {lifecycle.waypoints.length > 0 ? (
          <section aria-labelledby="run-lifecycle-heading">
            <h3
              id="run-lifecycle-heading"
              className="m-0 mb-2 text-[11px] font-medium tracking-wider text-muted-foreground uppercase"
            >
              Run lifecycle
            </h3>
            <RunLifecycleStrip
              ariaLabel="Run lifecycle waypoints"
              waypoints={lifecycle.waypoints}
              now={now ?? undefined}
              showPayload
            />
          </section>
        ) : null}
        <section aria-label="Stage waterfall">
          <h3 className="m-0 mb-2 text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
            Stage waterfall
          </h3>
          <LiveStageTimeline
            eventsUrl={`/api/admin/runs/${encodeURIComponent(run.id)}/events`}
            liveState={liveState}
            paused={paused}
            stages={run.stages}
            artifacts={run.artifacts}
            telemetry={run.lens_telemetry}
            startedAt={runStartTime(run) ?? ""}
            enqueuedAt={run.enqueued_at}
            endedAt={run.ended_at}
            showMeta
          />
        </section>
      </div>
    </Surface>
  );
}

function lensCostRows(lens: LensTelemetryRow[]): CostRow[] {
  return lens.map((l) => ({
    label: l.lens,
    count: l.step_count,
    tokens: l.input_tokens + l.output_tokens,
    totalCost: l.cost_usd,
  }));
}

function TokenCell({ label, value }: { label: string; value: number | null | undefined }) {
  return (
    <TraceLine>
      <TraceTitle>{label}</TraceTitle>
      <TraceDescription>{value != null ? value.toLocaleString() : "-"}</TraceDescription>
    </TraceLine>
  );
}

export function TelemetryPanel({ run }: { run: AdminRunWithDiagnostics }) {
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Telemetry"
          subtitle={
            run.telemetry?.model
              ? `${run.telemetry.model}${run.telemetry.provider ? ` via ${run.telemetry.provider}` : ""}`
              : "No telemetry recorded"
          }
        />
      }
    >
      {run.telemetry ? (
        <div className="flex flex-col gap-6">
          <Trace className="flex-row flex-wrap gap-x-6 gap-y-2">
            <TokenCell label="Input tokens" value={run.telemetry.input_tokens} />
            <TokenCell label="Output tokens" value={run.telemetry.output_tokens} />
            <TokenCell label="Reasoning" value={run.telemetry.reasoning_tokens} />
            <TokenCell label="Cache read" value={run.telemetry.cache_read_tokens} />
            <TokenCell label="Cache write" value={run.telemetry.cache_write_tokens} />
            <TokenCell label="Steps" value={run.telemetry.step_count} />
            <TraceLine>
              <TraceTitle>Cost</TraceTitle>
              <TraceDescription>${run.telemetry.cost_usd.toFixed(4)}{run.telemetry.is_byok ? " (BYOK)" : ""}</TraceDescription>
            </TraceLine>
          </Trace>
          {run.lens_telemetry.length > 0 && (
            <div>
              <div className="mb-2 text-xs tracking-wider text-muted-foreground uppercase">
                Per-skill spend
              </div>
              <CostTable rows={lensCostRows(run.lens_telemetry)} />
            </div>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          The runner has not posted telemetry for this run.
        </p>
      )}
    </Surface>
  );
}
