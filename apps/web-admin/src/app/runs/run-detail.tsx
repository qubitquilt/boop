"use client";

import { CostTable, RunStatusBadge, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { AdminRunWithDiagnostics, components } from "@boop/api-client/admin";
import { useRouter } from "next/navigation";
import type { CostRow } from "@boop/ui";
import { useNow } from "../../lib/use-now";
import { RunControls } from "./run-controls";

// BOOP-133: the run-detail view. Static snapshot — the stage
// waterfall, the per-skill spend, the artifacts, and the
// re-run lineage, all from BOOP-132's aggregation. BOOP-139
// makes this page live; BOOP-142/BOOP-143 add the controls.

type RunStage = components["schemas"]["RunStage"];
type LensTelemetryRow = components["schemas"]["LensTelemetryRow"];
type Artifact = components["schemas"]["Artifact"];

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

// StageWaterfall renders one bar per stage row on a common
// time axis: left edge = started_at, width = duration_ms. A
// stage with no ended_at is "open" — rendered hatched to the
// axis end; together with a stale heartbeat that is the stuck
// signal (BOOP-139 makes it live).
function StageWaterfall({ stages, run }: { stages: RunStage[]; run: AdminRunWithDiagnostics }) {
  if (stages.length === 0) {
    return <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }}>No stage rows recorded for this run.</p>;
  }
  const starts = stages.map((s) => new Date(s.started_at).getTime());
  const ends = stages
    .map((s) => (s.ended_at ? new Date(s.ended_at).getTime() : Number.NaN))
    .filter((n) => !Number.isNaN(n));
  const runEnd = run.ended_at ? new Date(run.ended_at).getTime() : Number.NaN;
  const t0 = Math.min(...starts, new Date(run.started_at).getTime());
  const candidates = [...ends];
  if (!Number.isNaN(runEnd)) candidates.push(runEnd);
  const t1 = candidates.length > 0 ? Math.max(...candidates) : Math.max(...starts);
  const span = Math.max(1, t1 - t0);

  const axisStyle = {
    position: "relative" as const,
    height: stages.length * 30 + 24,
    borderLeft: "1px solid var(--boop-border)",
    marginLeft: 140,
  };
  return (
    <div>
      {stages.map((s) => {
        const start = new Date(s.started_at).getTime();
        const dur = s.duration_ms ?? Math.max(0, t1 - start);
        const left = ((start - t0) / span) * 100;
        const width = Math.max(0.5, (dur / span) * 100);
        const open = s.ended_at == null;
        return (
          <div key={s.id} style={{ display: "flex", alignItems: "center", height: 30 }}>
            <div
              style={{
                width: 140,
                flexShrink: 0,
                fontSize: "var(--boop-font-size-xs)",
                color: "var(--boop-fg-muted)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                textAlign: "right",
                paddingRight: 8,
              }}
              title={s.stage}
            >
              {s.stage}
            </div>
            <div style={{ ...axisStyle }}>
              <div
                data-testid={`stage-bar-${s.stage}`}
                title={`${s.stage} · ${open ? "open" : fmtDuration(dur)}`}
                style={{
                  position: "absolute",
                  left: `${left}%`,
                  width: `${width}%`,
                  top: 4,
                  height: 20,
                  borderRadius: 3,
                  background: open
                    ? "repeating-linear-gradient(45deg, var(--boop-border), var(--boop-border) 4px, transparent 4px, transparent 8px)"
                    : "var(--boop-accent-soft)",
                  border: `1px solid ${open ? "var(--boop-border)" : "var(--boop-accent)"}`,
                }}
              />
            </div>
            <div style={{ marginLeft: 8, fontSize: "var(--boop-font-size-2xs)", color: open ? "var(--boop-status-pending-fg)" : "var(--boop-fg-muted)", whiteSpace: "nowrap" }}>
              {open ? "open" : fmtDuration(dur)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// StageMeta renders the opaque meta blob as expandable JSON —
// opaque by contract, so pass through pretty-printed, never
// parsed into meaning.
function StageMeta({ meta }: { meta: string }) {
  if (!meta) return null;
  let pretty = meta;
  try {
    pretty = JSON.stringify(JSON.parse(meta), null, 2);
  } catch {
    // not JSON — show the raw string
  }
  return (
    <details style={{ marginLeft: 148, marginTop: 2, marginBottom: 6 }}>
      <summary style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)", cursor: "pointer" }}>meta</summary>
      <pre
        style={{
          fontSize: "var(--boop-font-size-2xs)",
          background: "var(--boop-surface-2, var(--boop-surface))",
          border: "1px solid var(--boop-border)",
          borderRadius: "var(--boop-radius-sm)",
          padding: 8,
          overflowX: "auto",
          maxHeight: 240,
        }}
      >
        {pretty}
      </pre>
    </details>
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
      <span style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)", textTransform: "uppercase", letterSpacing: "0.06em" }}>{label}</span>
      <span style={{ fontSize: "var(--boop-font-size-sm)", fontWeight: 550 }}>{value != null ? value.toLocaleString() : "—"}</span>
    </div>
  );
}

function ArtifactRows({ artifacts }: { artifacts: Artifact[] }) {
  if (artifacts.length === 0) {
    return <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }}>No artifacts recorded for this run.</p>;
  }
  // Metadata only: the by-id download route is BOOP-127
  // (not landed), so there is nothing to link yet.
  return (
    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--boop-font-size-sm)" }}>
      <thead>
        <tr style={{ textAlign: "left", color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-2xs)", textTransform: "uppercase", letterSpacing: "0.06em" }}>
          <th style={{ padding: "6px 8px" }}>Kind</th>
          <th style={{ padding: "6px 8px" }}>Key</th>
          <th style={{ padding: "6px 8px", textAlign: "right" }}>Size</th>
          <th style={{ padding: "6px 8px" }}>SHA-256</th>
          <th style={{ padding: "6px 8px" }}>Uploaded</th>
        </tr>
      </thead>
      <tbody>
        {artifacts.map((a) => (
          <tr key={a.id} style={{ borderTop: "1px solid var(--boop-border)" }}>
            <td style={{ padding: "6px 8px", fontWeight: 550 }}>{a.kind}</td>
            <td style={{ padding: "6px 8px", fontFamily: "var(--boop-font-mono, monospace)", fontSize: "var(--boop-font-size-2xs)" }}>{a.s3_key}</td>
            <td style={{ padding: "6px 8px", textAlign: "right" }}>{fmtBytes(a.size_bytes)}</td>
            <td style={{ padding: "6px 8px", fontFamily: "var(--boop-font-mono, monospace)", fontSize: "var(--boop-font-size-2xs)" }}>{a.sha256.slice(0, 12)}</td>
            <td style={{ padding: "6px 8px" }}>{a.uploaded ? "yes" : "pending"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function navLink(router: ReturnType<typeof useRouter>, href: string, text: string) {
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

// RunDetailSections is the presentational body the static
// page (BOOP-133) and the live wrapper (BOOP-139) share.
export function RunDetailSections({
  run,
  polledError,
}: {
  run: AdminRunWithDiagnostics;
  polledError?: string | null;
}) {
  const router = useRouter();
  const now = useNow();
  const running = run.status === "running" || run.status === "pending";
  // Heartbeat staleness reads the wall clock — gated behind the
  // mounted clock so SSR and the client's first render agree.
  const staleHeartbeat =
    running &&
    now != null &&
    (!run.last_heartbeat_at || now - new Date(run.last_heartbeat_at).getTime() > 90_000);

  const headerRow = {
    display: "flex",
    gap: "var(--boop-spacing-lg)",
    flexWrap: "wrap" as const,
    alignItems: "center",
    fontSize: "var(--boop-font-size-sm)",
  };

  return (
    <>
      <Surface
        header={
          <SurfaceHeaderTitle title={run.id} subtitle={`${run.owner}/${run.repo}#${run.pr_number} · ${run.commit_sha.slice(0, 7)}`} />
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-md)" }}>
          {polledError ? (
            <p style={{ color: "var(--boop-blocking)", fontSize: "var(--boop-font-size-xs)" }}>
              Live refresh failed: {polledError}
            </p>
          ) : null}
          <div style={headerRow}>
            <RunStatusBadge status={run.status} />
            {run.tenant_id ? navLink(router, `/tenants/${run.tenant_id}`, `tenant: ${run.tenant_id}`) : <span style={{ color: "var(--boop-fg-muted)" }}>legacy run</span>}
            <a
              href={`https://github.com/${run.owner}/${run.repo}/pull/${run.pr_number}`}
              target="_blank"
              rel="noreferrer"
              style={{ color: "var(--boop-accent)" }}
            >
              PR #{run.pr_number}
            </a>
            <span>started {run.started_at.slice(0, 16).replace("T", " ")}</span>
            <span>{run.ended_at ? `ended ${run.ended_at.slice(0, 16).replace("T", " ")}` : "not ended"}</span>
            <span>{run.duration_ms != null ? fmtDuration(run.duration_ms) : running ? runningAge(run.started_at, now) : "—"}</span>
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
                  borderRadius: "var(--boop-radius-pill)",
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
              {run.error ? <div style={{ fontFamily: "var(--boop-font-mono, monospace)", fontSize: "var(--boop-font-size-xs)", whiteSpace: "pre-wrap" }}>{run.error}</div> : null}
            </div>
          )}
          {(run.parent_run_id || run.superseded_by_id) && (
            <div style={{ display: "flex", gap: "var(--boop-spacing-sm)", alignItems: "center", fontSize: "var(--boop-font-size-xs)" }}>
              <span style={{ color: "var(--boop-fg-muted)" }}>Lineage:</span>
              {run.parent_run_id && (
                <span
                  style={{ border: "1px solid var(--boop-border)", borderRadius: "var(--boop-radius-pill)", padding: "1px 8px" }}
                >
                  parent {navLink(router, `/runs/${encodeURIComponent(run.parent_run_id)}`, run.parent_run_id)}
                </span>
              )}
              {run.superseded_by_id && (
                <span style={{ border: "1px solid var(--boop-border)", borderRadius: "var(--boop-radius-pill)", padding: "1px 8px" }}>
                  superseded by {navLink(router, `/runs/${encodeURIComponent(run.superseded_by_id)}`, run.superseded_by_id)}
                </span>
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

      <Surface header={<SurfaceHeaderTitle title="Stage waterfall" subtitle="Receiver-stamped; one clock for the whole run" />}>
        <div style={{ display: "flex", flexDirection: "column" }}>
          <StageWaterfall stages={run.stages} run={run} />
          {run.stages.map((s) => (
            <StageMeta key={s.id} meta={s.meta ?? ""} />
          ))}
        </div>
      </Surface>

      <Surface header={<SurfaceHeaderTitle title="Telemetry" subtitle={run.telemetry?.model ? `${run.telemetry.model}${run.telemetry.provider ? ` via ${run.telemetry.provider}` : ""}` : "No telemetry recorded"} />}>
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
                <span style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)", textTransform: "uppercase", letterSpacing: "0.06em" }}>Cost</span>
                <span style={{ fontSize: "var(--boop-font-size-sm)", fontWeight: 550 }}>${run.telemetry.cost_usd.toFixed(4)}{run.telemetry.is_byok ? " (BYOK)" : ""}</span>
              </div>
            </div>
            {run.lens_telemetry.length > 0 && (
              <div>
                <div style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 8 }}>
                  Per-skill spend
                </div>
                <CostTable rows={lensCostRows(run.lens_telemetry)} />
              </div>
            )}
          </div>
        ) : (
          <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }}>The runner has not posted telemetry for this run.</p>
        )}
      </Surface>

      <Surface header={<SurfaceHeaderTitle title="Artifacts" subtitle="Captured per call; downloads arrive with the by-id route" />}>
        <ArtifactRows artifacts={run.artifacts} />
      </Surface>

      <Surface header={<SurfaceHeaderTitle title="Controls" subtitle="Operator actions; every write is audited" />}>
        <RunControls run={run} onChanged={() => { /* the live wrapper's polling re-renders with fresh data */ }} />
      </Surface>
    </>
  );
}

function runningAge(startedAt: string, now: number | null): string {
  const started = new Date(startedAt).getTime();
  if (Number.isNaN(started)) return "running";
  if (now == null) return "running";
  return `running · ${fmtDuration(Math.max(0, now - started))}`;
}
