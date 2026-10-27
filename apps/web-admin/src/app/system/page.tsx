import Link from "next/link";
import type { CSSProperties } from "react";
import { KpiCard, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { AdminRunsResponse, components } from "@boop/api-client/admin";
import { adminRunsList, adminSystemHealth } from "@boop/api-client/admin";
import { adminApi } from "../../lib/admin-api";
import { BudgetBar } from "../../lib/charts";
import { FailureClassTable } from "./failure-class-table";


// Static page title. The page renders as "System" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "System" };

// BOOP-141: the system-health page over BOOP-140's endpoint.
// Five panels: Now (what is in flight), stuck runs (the
// reconciler's orphan-grace definition), performance
// (7d/30d percentiles), analysis conditions (run_stats,
// greyed when sparse), and the per-tenant fleet rollup.

export const dynamic = "force-dynamic";

type Run = components["schemas"]["AdminRun"];
type FleetRow = components["schemas"]["SystemHealthFleetRow"];

function fmtAge(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function StuckRunsPanel({ runs }: { runs: Run[] }) {
  if (runs.length === 0) {
    return (
      <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)", margin: 0 }}>
        No runs are past the reconciler&apos;s orphan grace.
      </p>
    );
  }
  return (
    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--boop-font-size-sm)" }}>
      <thead>
        <tr style={{ textAlign: "left", color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-2xs)", textTransform: "uppercase", letterSpacing: "0.06em" }}>
          <th style={{ padding: "6px 8px" }}>Run</th>
          <th style={{ padding: "6px 8px" }}>Tenant</th>
          <th style={{ padding: "6px 8px" }}>PR</th>
          <th style={{ padding: "6px 8px" }}>Heartbeat</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => (
          <tr key={r.id} style={{ borderTop: "1px solid var(--boop-border)" }}>
            <td style={{ padding: "6px 8px" }}>
              <Link href={`/runs/${r.id}`} style={{ color: "var(--boop-accent)" }}>{r.id}</Link>
            </td>
            <td style={{ padding: "6px 8px" }}>
              {r.tenant_id ? (
                <Link href={`/tenants/${r.tenant_id}`} style={{ color: "var(--boop-accent)" }}>{r.tenant_id}</Link>
              ) : (
                <span style={{ color: "var(--boop-fg-muted)" }}>legacy</span>
              )}
            </td>
            <td style={{ padding: "6px 8px" }}>{r.owner}/{r.repo}#{r.pr_number}</td>
            <td style={{ padding: "6px 8px", color: "var(--boop-blocking)" }}>
              {r.last_heartbeat_at ? `${fmtAge((Date.now() - new Date(r.last_heartbeat_at).getTime()) / 1000)} ago` : "never"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function FleetTable({ rows }: { rows: FleetRow[] }) {
  if (rows.length === 0) {
    return (
      <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)", margin: 0 }}>
        No tenant activity in the last 24 hours.
      </p>
    );
  }
  return (
    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--boop-font-size-sm)" }}>
      <thead>
        <tr style={{ textAlign: "left", color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-2xs)", textTransform: "uppercase", letterSpacing: "0.06em" }}>
          <th style={{ padding: "6px 8px" }}>Tenant</th>
          <th style={{ padding: "6px 8px", textAlign: "right" }}>Runs 24h</th>
          <th style={{ padding: "6px 8px", textAlign: "right" }}>Failures 24h</th>
          <th style={{ padding: "6px 8px", textAlign: "right" }}>Stuck</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.tenant_id} style={{ borderTop: "1px solid var(--boop-border)" }}>
            <td style={{ padding: "6px 8px" }}>
              <Link href={`/tenants/${r.tenant_id}`} style={{ color: "var(--boop-accent)" }}>{r.tenant_id}</Link>
            </td>
            <td style={{ padding: "6px 8px", textAlign: "right" }}>{r.runs_24h}</td>
            <td style={{ padding: "6px 8px", textAlign: "right", color: r.failures_24h > 0 ? "var(--boop-blocking)" : undefined }}>{r.failures_24h}</td>
            <td style={{ padding: "6px 8px", textAlign: "right", color: r.stuck > 0 ? "var(--boop-blocking)" : undefined }}>{r.stuck}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function percentile(v: number | null | undefined): string {
  return v != null ? `${(v / 1000).toFixed(1)}s` : "insufficient data";
}

// RecentFailuresTable lists the newest failed runs with their
// failure class and error text, each linking into the run detail
// where the stage waterfall and the run log carry the full stack.
// The health endpoint only counts failure classes; the error detail
// lives on the run, so this reads the runs feed.
function RecentFailuresTable({ runs }: { runs: AdminRunsResponse["runs"] }) {
  if (runs.length === 0) {
    return (
      <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)", margin: 0 }}>
        No failed runs in the window.
      </p>
    );
  }
  return (
    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--boop-font-size-sm)" }}>
      <thead>
        <tr style={thRow}>
          <th style={th}>When</th>
          <th style={th}>Run</th>
          <th style={th}>Tenant</th>
          <th style={th}>Class</th>
          <th style={th}>Error</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => (
          <tr key={r.id} style={{ borderTop: "1px solid var(--boop-border)" }}>
            <td style={td}>{r.started_at.slice(0, 16).replace("T", " ")}</td>
            <td style={td}>
              <Link href={`/runs/${encodeURIComponent(r.id)}`} style={{ color: "var(--boop-accent)" }}>
                {r.owner}/{r.repo}#{r.pr_number}
              </Link>
            </td>
            <td style={td}>
              {r.tenant_id ? (
                <Link href={`/tenants/${r.tenant_id}`} style={{ color: "var(--boop-accent)" }}>
                  {r.tenant_id}
                </Link>
              ) : (
                <span style={{ color: "var(--boop-fg-muted)" }}>legacy</span>
              )}
            </td>
            <td style={td}>{r.failure_class || "—"}</td>
            <td style={{ ...td, fontFamily: "var(--boop-font-mono, monospace)", fontSize: "var(--boop-font-size-2xs)" }}>
              <span title={r.error ?? ""}>
                {r.error ? (r.error.length > 90 ? `${r.error.slice(0, 90)}…` : r.error) : "—"}
              </span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const thRow: CSSProperties = {
  textAlign: "left",
  color: "var(--boop-fg-muted)",
  fontSize: "var(--boop-font-size-2xs)",
  textTransform: "uppercase",
  letterSpacing: "0.06em",
};
const th: CSSProperties = { padding: "6px 8px" };
const td: CSSProperties = { padding: "6px 8px" };

export default async function SystemPage() {
  const api = await adminApi();
  let data: components["schemas"]["AdminSystemHealthResponse"] | null = null;
  let error: string | null = null;
  try {
    data = await adminSystemHealth(api);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  // Recent failures are a separate read — the health endpoint counts
  // failure classes but does not carry the error text. Best-effort:
  // the health panels are the page's job.
  let failures: AdminRunsResponse["runs"] = [];
  try {
    failures = (await adminRunsList(api, "status=failed&limit=50")).runs;
  } catch {
    // panel degrades to empty
  }
  const now = data?.now;
  const analysis = data?.analysis_conditions;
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
      {error ? (
        <p style={{ color: "var(--boop-blocking)", fontSize: "var(--boop-font-size-sm)" }}>
          Failed to load: {error}
        </p>
      ) : null}
      {now ? (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: 10 }}>
          <KpiCard label="Pending runs" value={String(now.pending_runs)} />
          <KpiCard label="Running runs" value={String(now.running_runs)} />
          <KpiCard label="Runs last hour" value={String(now.runs_last_hour)} />
          <KpiCard
            label="Stuck runs"
            value={String(now.stuck_runs)}
            accent={now.stuck_runs > 0 ? "warn" : "default"}
          />
          <KpiCard
            label="Oldest pending"
            value={now.oldest_pending_age_seconds != null ? fmtAge(now.oldest_pending_age_seconds) : "—"}
          />
        </div>
      ) : null}

      <Surface header={<SurfaceHeaderTitle title="Stuck runs" subtitle="Running with no heartbeat past the reconciler's 1h orphan grace" />}>
        <StuckRunsPanel runs={data?.stuck_runs ?? []} />
      </Surface>

      <Surface header={<SurfaceHeaderTitle title="Performance" subtitle="Completed (succeeded | failed) runs only" />}>
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-lg)" }}>
          <div style={{ display: "flex", gap: "var(--boop-spacing-xl)", flexWrap: "wrap" }}>
            <div>
              <div style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)", textTransform: "uppercase", letterSpacing: "0.06em" }}>7d p50 / p95</div>
              <div style={{ fontSize: "var(--boop-font-size-sm)", fontWeight: 550 }}>
                {percentile(data?.performance.window_7d.duration_p50_ms)} / {percentile(data?.performance.window_7d.duration_p95_ms)}
              </div>
            </div>
            <div>
              <div style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)", textTransform: "uppercase", letterSpacing: "0.06em" }}>30d p50 / p95</div>
              <div style={{ fontSize: "var(--boop-font-size-sm)", fontWeight: 550 }}>
                {percentile(data?.performance.window_30d.duration_p50_ms)} / {percentile(data?.performance.window_30d.duration_p95_ms)}
              </div>
            </div>
            <div>
              <div style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)", textTransform: "uppercase", letterSpacing: "0.06em" }}>Success rate 30d</div>
              <div style={{ fontSize: "var(--boop-font-size-sm)", fontWeight: 550 }}>
                {data?.performance.window_30d.completed_runs
                  ? `${Math.round((data.performance.window_30d.success_rate ?? 0) * 100)}%`
                  : "insufficient data"}
              </div>
            </div>
          </div>
          <p style={{ margin: 0, color: "var(--boop-fg-faint)", fontSize: "var(--boop-font-size-2xs)" }}>
            {data?.performance.window_7d.completed_runs ?? 0} completed runs (7d) ·{" "}
            {data?.performance.window_30d.completed_runs ?? 0} (30d) · percentiles need 10 completed runs and a
            recorded end
          </p>
          {data?.performance.window_30d.completed_runs ? (
            <BudgetBar pct={Math.round(((data.performance.window_30d.success_rate ?? 0)) * 100)} />
          ) : null}
          <FailureClassTable rows={data?.performance.failure_classes ?? []} />
        </div>
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Recent failures"
            subtitle="Each links to the run; the stage waterfall and run log carry the full stack"
          />
        }
      >
        <RecentFailuresTable runs={failures} />
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Analysis conditions (30d)"
            subtitle={
              analysis && analysis.sampled_runs > 0
                ? `${analysis.sampled_runs} runs reported stats`
                : "No run has reported analysis stats yet (BOOP-135)"
            }
          />
        }
      >
        {analysis && analysis.sampled_runs > 0 ? (
          <div style={{ display: "flex", gap: "var(--boop-spacing-xl)", flexWrap: "wrap" }}>
            <div>
              <div style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)", textTransform: "uppercase", letterSpacing: "0.06em" }}>Median repo size</div>
              <div style={{ fontSize: "var(--boop-font-size-sm)", fontWeight: 550 }}>
                {analysis.median_repo_size_bytes != null ? fmtBytes(analysis.median_repo_size_bytes) : "—"}
              </div>
            </div>
            <div>
              <div style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)", textTransform: "uppercase", letterSpacing: "0.06em" }}>Codegraph live</div>
              <div style={{ fontSize: "var(--boop-font-size-sm)", fontWeight: 550 }}>
                {Math.round(analysis.codegraph_initialized_rate * 100)}%
              </div>
            </div>
            <div>
              <div style={{ fontSize: "var(--boop-font-size-2xs)", color: "var(--boop-fg-muted)", textTransform: "uppercase", letterSpacing: "0.06em" }}>Median index time</div>
              <div style={{ fontSize: "var(--boop-font-size-sm)", fontWeight: 550 }}>
                {analysis.median_codegraph_index_ms != null ? `${(analysis.median_codegraph_index_ms / 1000).toFixed(1)}s` : "—"}
              </div>
            </div>
          </div>
        ) : (
          <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)", margin: 0 }}>
            {"Greyed: no runs have posted run_stats yet, so there is nothing honest to show."}
          </p>
        )}
      </Surface>

      <Surface header={<SurfaceHeaderTitle title="Fleet (24h)" subtitle="Per-tenant activity; stuck ignores the window" />}>
        <FleetTable rows={data?.fleet ?? []} />
      </Surface>
    </div>
  );
}
