"use client";

import {
  CostTable,
  RunStatusBadge,
  StageTimeline,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { AdminRunWithDiagnostics, components } from "@boop/api-client/admin";
import { useRouter } from "next/navigation";
import type { CostRow } from "@boop/ui";
import type { ReactNode } from "react";
import { useNow } from "../../lib/use-now";

// The run-detail presentational pieces. BOOP-133 defined the
// static snapshot, BOOP-139 made it live, BOOP-142/143 added the
// controls. The page is now tabbed (the live wrapper owns the tab
// plus polling); these are the panels it renders.

type LensTelemetryRow = components["schemas"]["LensTelemetryRow"];

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

// runDurationMs prefers the stamped duration_ms and falls back to
// ended_at - started_at. A run finalised before the receiver stamped
// ended_at has neither, so the caller also passes the last stage's
// end when it has one (see runEndMs).
export function runDurationMs(run: AdminRunWithDiagnostics): number | null {
  if (typeof run.duration_ms === "number" && run.duration_ms > 0) return run.duration_ms;
  const end = runEndMs(run);
  if (end == null) return null;
  const ms = end - new Date(run.started_at).getTime();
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

function runningAge(startedAt: string, now: number | null): string {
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
      style={{ color: "var(--boop-accent)" }}
    >
      {text}
    </a>
  );
}

function MetaChip({ children }: { children: ReactNode }) {
  return (
    <span
      style={{
        border: "1px solid var(--boop-border)",
        borderRadius: "var(--boop-radius-sm)",
        padding: "1px 8px",
      }}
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
  const running = run.status === "running" || run.status === "pending";
  const staleHeartbeat =
    running &&
    now != null &&
    (!run.last_heartbeat_at || now - new Date(run.last_heartbeat_at).getTime() > 90_000);
  const duration = runDurationMs(run);

  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title={run.id}
          subtitle={`${run.owner}/${run.repo}#${run.pr_number} · ${run.commit_sha.slice(0, 7)}`}
        />
      }
      actions={actions}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-md)" }}>
        <div
          style={{
            display: "flex",
            gap: "var(--boop-spacing-lg)",
            flexWrap: "wrap",
            alignItems: "center",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          <RunStatusBadge status={run.status} />
          {run.tenant_id ? (
            navLink(router, `/tenants/${run.tenant_id}`, `tenant: ${run.tenant_id}`)
          ) : (
            <span style={{ color: "var(--boop-fg-muted)" }}>legacy run</span>
          )}
          <a
            href={`https://github.com/${run.owner}/${run.repo}/pull/${run.pr_number}`}
            target="_blank"
            rel="noreferrer"
            style={{ color: "var(--boop-accent)" }}
          >
            PR #{run.pr_number}
          </a>
          <span>started {run.started_at.slice(0, 16).replace("T", " ")}</span>
          <span>
            {run.ended_at
              ? `ended ${run.ended_at.slice(0, 16).replace("T", " ")}`
              : running
                ? "in flight"
                : "end not recorded"}
          </span>
          <span>
            {duration != null ? fmtDuration(duration) : running ? runningAge(run.started_at, now) : "—"}
          </span>
          {staleHeartbeat && (
            <a
              href="/system"
              data-testid="stale-heartbeat"
              onClick={(e) => {
                e.preventDefault();
                router.push("/system");
              }}
              style={{
                padding: "1px 8px",
                borderRadius: "var(--boop-radius-sm)",
                border: "1px solid var(--boop-status-pending-fg)",
                color: "var(--boop-status-pending-fg)",
                fontSize: "var(--boop-font-size-xs)",
              }}
              title="No heartbeat for over 90s — the runner beats every 30s"
            >
              stalled?
            </a>
          )}
        </div>
        {(run.failure_class || run.error) && (
          <div
            style={{
              border: "1px solid var(--boop-blocking-border)",
              borderRadius: "var(--boop-radius-sm)",
              padding: "var(--boop-spacing-sm) var(--boop-spacing-md)",
              fontSize: "var(--boop-font-size-sm)",
            }}
          >
            <strong>{run.failure_class || "failure"}</strong>
            {run.error ? (
              <div
                style={{
                  fontFamily: "var(--boop-font-mono, monospace)",
                  fontSize: "var(--boop-font-size-xs)",
                  whiteSpace: "pre-wrap",
                }}
              >
                {run.error}
              </div>
            ) : null}
          </div>
        )}
        {(run.parent_run_id || run.superseded_by_id) && (
          <div
            style={{
              display: "flex",
              gap: "var(--boop-spacing-sm)",
              alignItems: "center",
              fontSize: "var(--boop-font-size-xs)",
            }}
          >
            <span style={{ color: "var(--boop-fg-muted)" }}>Lineage:</span>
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
          <div style={{ fontSize: "var(--boop-font-size-sm)" }}>
            {navLink(router, `/tenants/${run.tenant_id}`, "Findings and feedback live on the tenant's run view")}
          </div>
        )}
      </div>
    </Surface>
  );
}

// StagesPanel is the run's stage list. The waterfall chart and the
// stage rows are one component: the shared StageTimeline draws both,
// on one time axis, so the seven stages of a run are drawn once
// rather than once as a chart and again as a list.
export function StagesPanel({ run }: { run: AdminRunWithDiagnostics }) {
  return (
    <Surface
      header={
        <SurfaceHeaderTitle title="Stage waterfall" subtitle="Receiver-stamped; one clock for the whole run" />
      }
    >
      <StageTimeline
        stages={run.stages}
        artifacts={run.artifacts}
        telemetry={run.lens_telemetry}
        startedAt={run.started_at}
        endedAt={run.ended_at}
        showMeta
      />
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
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span
        style={{
          fontSize: "var(--boop-font-size-2xs)",
          color: "var(--boop-fg-muted)",
          textTransform: "uppercase",
          letterSpacing: "0.06em",
        }}
      >
        {label}
      </span>
      <span style={{ fontSize: "var(--boop-font-size-sm)", fontWeight: 550 }}>
        {value != null ? value.toLocaleString() : "—"}
      </span>
    </div>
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
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-lg)" }}>
          <div style={{ display: "flex", gap: "var(--boop-spacing-xl)", flexWrap: "wrap" }}>
            <TokenCell label="Input tokens" value={run.telemetry.input_tokens} />
            <TokenCell label="Output tokens" value={run.telemetry.output_tokens} />
            <TokenCell label="Reasoning" value={run.telemetry.reasoning_tokens} />
            <TokenCell label="Cache read" value={run.telemetry.cache_read_tokens} />
            <TokenCell label="Cache write" value={run.telemetry.cache_write_tokens} />
            <TokenCell label="Steps" value={run.telemetry.step_count} />
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span
                style={{
                  fontSize: "var(--boop-font-size-2xs)",
                  color: "var(--boop-fg-muted)",
                  textTransform: "uppercase",
                  letterSpacing: "0.06em",
                }}
              >
                Cost
              </span>
              <span style={{ fontSize: "var(--boop-font-size-sm)", fontWeight: 550 }}>
                ${run.telemetry.cost_usd.toFixed(4)}
                {run.telemetry.is_byok ? " (BYOK)" : ""}
              </span>
            </div>
          </div>
          {run.lens_telemetry.length > 0 && (
            <div>
              <div
                style={{
                  fontSize: "var(--boop-font-size-2xs)",
                  color: "var(--boop-fg-muted)",
                  textTransform: "uppercase",
                  letterSpacing: "0.06em",
                  marginBottom: 8,
                }}
              >
                Per-skill spend
              </div>
              <CostTable rows={lensCostRows(run.lens_telemetry)} />
            </div>
          )}
        </div>
      ) : (
        <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }}>
          The runner has not posted telemetry for this run.
        </p>
      )}
    </Surface>
  );
}
