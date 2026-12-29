import Link from "next/link";
import type { ReactNode } from "react";
import {
  Alert,
  AlertDescription,
  KpiCard,
  Surface,
  SurfaceHeaderTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@boop/ui";
import type { AdminRunsResponse, components } from "@boop/api-client/admin";
import { adminRunsList, adminSystemHealth } from "@boop/api-client/admin";
import { adminApi } from "../../lib/admin-api";
import { BudgetBar } from "../../lib/charts";
import { runStartTime } from "../../lib/run-time";
import { FailureClassTable } from "./failure-class-table";
import { receiverStampRow } from "./receiver-stamp";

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

function percentile(v: number | null | undefined): string {
  return v != null ? `${(v / 1000).toFixed(1)}s` : "insufficient data";
}

const LINK = "font-medium text-primary underline-offset-4 hover:underline";
const EMPTY = "m-0 text-sm text-muted-foreground";

/** A labelled figure: the caption above, the value below. */
function Figure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs tracking-wider text-muted-foreground uppercase">{label}</dt>
      <dd className="m-0 text-sm font-semibold tabular-nums">{children}</dd>
    </div>
  );
}

function StuckRunsPanel({ runs }: { runs: Run[] }) {
  if (runs.length === 0) {
    return <p className={EMPTY}>No runs are past the reconciler&apos;s orphan grace.</p>;
  }
  return (
    <div data-boop-scroll-x="" className="overflow-x-auto">
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Run</TableHead>
          <TableHead>Tenant</TableHead>
          <TableHead>PR</TableHead>
          <TableHead>Heartbeat</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((r) => (
          <TableRow key={r.id}>
            <TableCell>
              <Link href={`/runs/${r.id}`} className={LINK}>
                {r.id}
              </Link>
            </TableCell>
            <TableCell>
              {r.tenant_id ? (
                <Link href={`/tenants/${r.tenant_id}`} className={LINK}>
                  {r.tenant_id}
                </Link>
              ) : (
                <span className="text-muted-foreground">legacy</span>
              )}
            </TableCell>
            <TableCell>
              {r.owner}/{r.repo}#{r.pr_number}
            </TableCell>
            <TableCell className="text-tier-blocking">
              {r.last_heartbeat_at
                ? `${fmtAge((Date.now() - new Date(r.last_heartbeat_at).getTime()) / 1000)} ago`
                : "never"}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
    </div>
  );
}

function FleetTable({ rows }: { rows: FleetRow[] }) {
  if (rows.length === 0) {
    return <p className={EMPTY}>No tenant activity in the last 24 hours.</p>;
  }
  return (
    <div data-boop-scroll-x="" className="overflow-x-auto">
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Tenant</TableHead>
          <TableHead className="text-right">Runs 24h</TableHead>
          <TableHead className="text-right">Failures 24h</TableHead>
          <TableHead className="text-right">Stuck</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.tenant_id}>
            <TableCell>
              <Link href={`/tenants/${r.tenant_id}`} className={LINK}>
                {r.tenant_id}
              </Link>
            </TableCell>
            <TableCell className="text-right tabular-nums">{r.runs_24h}</TableCell>
            <TableCell
              className={`text-right tabular-nums ${r.failures_24h > 0 ? "text-tier-blocking" : ""}`}
            >
              {r.failures_24h}
            </TableCell>
            <TableCell className={`text-right tabular-nums ${r.stuck > 0 ? "text-tier-blocking" : ""}`}>
              {r.stuck}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
    </div>
  );
}

// RecentFailuresTable lists the newest failed runs with their
// failure class and error text, each linking into the run detail
// where the stage waterfall and the run log carry the full stack.
// The health endpoint only counts failure classes; the error detail
// lives on the run, so this reads the runs feed.
function RecentFailuresTable({ runs }: { runs: AdminRunsResponse["runs"] }) {
  if (runs.length === 0) {
    return <p className={EMPTY}>No failed runs in the window.</p>;
  }
  return (
    <div data-boop-scroll-x="" className="overflow-x-auto">
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>When</TableHead>
          <TableHead>Run</TableHead>
          <TableHead>Tenant</TableHead>
          <TableHead>Class</TableHead>
          <TableHead>Error</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((r) => (
          <TableRow key={r.id}>
            <TableCell className="tabular-nums">
              {runStartTime(r)?.slice(0, 16).replace("T", " ") ?? "—"}
            </TableCell>
            <TableCell>
              <Link href={`/runs/${encodeURIComponent(r.id)}`} className={LINK}>
                {r.owner}/{r.repo}#{r.pr_number}
              </Link>
            </TableCell>
            <TableCell>
              {r.tenant_id ? (
                <Link href={`/tenants/${r.tenant_id}`} className={LINK}>
                  {r.tenant_id}
                </Link>
              ) : (
                <span className="text-muted-foreground">legacy</span>
              )}
            </TableCell>
            <TableCell>{r.failure_class || "—"}</TableCell>
            <TableCell className="font-mono text-xs">
              <span title={r.error ?? ""}>
                {r.error ? (r.error.length > 90 ? `${r.error.slice(0, 90)}…` : r.error) : "—"}
              </span>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
    </div>
  );
}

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
  // failure classes but does not carry the error text. Degrade explicitly
  // rather than showing an empty success-looking table on error.
  let failures: AdminRunsResponse["runs"] = [];
  let failuresUnavailable = false;
  try {
    failures = (await adminRunsList(api, "status=failed&limit=50")).runs;
  } catch {
    failuresUnavailable = true;
  }
  const now = data?.now;
  const analysis = data?.analysis_conditions;
  const rawSuccessRate30d = data?.performance.window_30d.success_rate;
  const errorBudgetRemainingPct =
    typeof rawSuccessRate30d === "number"
      ? Math.max(0, Math.min(100, Math.round((1 - (1 - rawSuccessRate30d) / 0.05) * 100)))
      : null;
  // The receiver stamp is required in the schema, but the payload is
  // cast JSON — a missing or empty field must degrade to no row, never
  // crash the render (same guard as the shell footer's parser). The
  // pure helper keeps that degrade path unit-testable.
  const receiver = receiverStampRow(data);
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-8 p-[var(--boop-gutter)]">
      {error ? <p className="text-sm text-tier-blocking">Failed to load: {error}</p> : null}

      {receiver ? (
        <dl className="m-0 flex flex-wrap gap-8">
          <Figure label="Receiver">
            {receiver.version} ({receiver.shortCommit})
          </Figure>
        </dl>
      ) : null}

      {now ? (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,200px),1fr))] gap-2.5">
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
          <KpiCard
            label="Failed provisioning"
            value={String(now.failed_provisioning_tenants)}
            accent={now.failed_provisioning_tenants > 0 ? "warn" : "default"}
          />
        </div>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Stuck runs"
            subtitle="Running with no heartbeat past the reconciler's 1h orphan grace"
          />
        }
      >
        <StuckRunsPanel runs={data?.stuck_runs ?? []} />
      </Surface>

      <Surface
        header={<SurfaceHeaderTitle title="Performance" subtitle="Completed (succeeded | failed) runs only" />}
      >
        <div className="flex flex-col gap-6">
          <dl className="m-0 flex flex-wrap gap-8">
            <Figure label="7d p50 / p95">
              {percentile(data?.performance.window_7d.duration_p50_ms)} /{" "}
              {percentile(data?.performance.window_7d.duration_p95_ms)}
            </Figure>
            <Figure label="30d p50 / p95">
              {percentile(data?.performance.window_30d.duration_p50_ms)} /{" "}
              {percentile(data?.performance.window_30d.duration_p95_ms)}
            </Figure>
            <Figure label="Success rate 30d">
              {data?.performance.window_30d.completed_runs
                ? `${Math.round((data.performance.window_30d.success_rate ?? 0) * 100)}%`
                : "insufficient data"}
            </Figure>
          </dl>
          <p className="m-0 text-xs text-muted-foreground">
            {data?.performance.window_7d.completed_runs ?? 0} completed runs (7d) ·{" "}
            {data?.performance.window_30d.completed_runs ?? 0} (30d) · percentiles need 10 completed runs and a
            recorded end
          </p>
          {data?.performance.window_30d.completed_runs && errorBudgetRemainingPct != null ? (
            <BudgetBar pct={errorBudgetRemainingPct} />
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
        {failuresUnavailable ? (
          <Alert variant="destructive">
            <AlertDescription>
              Could not load recent failed runs right now. Check receiver health and retry.
            </AlertDescription>
          </Alert>
        ) : (
          <RecentFailuresTable runs={failures} />
        )}
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Analysis conditions (30d)"
            subtitle={
              analysis && analysis.sampled_runs > 0
                ? `${analysis.sampled_runs} runs reported stats`
                : "No analysis stats reported in the last 30 days."
            }
          />
        }
      >
        {analysis && analysis.sampled_runs > 0 ? (
          <dl className="m-0 flex flex-wrap gap-8">
            <Figure label="Median repo size">
              {analysis.median_repo_size_bytes != null ? fmtBytes(analysis.median_repo_size_bytes) : "—"}
            </Figure>
            <Figure label="Codegraph live">{Math.round(analysis.codegraph_initialized_rate * 100)}%</Figure>
            <Figure label="Median index time">
              {analysis.median_codegraph_index_ms != null
                ? `${(analysis.median_codegraph_index_ms / 1000).toFixed(1)}s`
                : "—"}
            </Figure>
          </dl>
        ) : (
          <p className={EMPTY}>No analysis stats reported in the last 30 days.</p>
        )}
      </Surface>

      <Surface header={<SurfaceHeaderTitle title="Fleet (24h)" subtitle="Per-tenant activity; stuck ignores the window" />}>
        <FleetTable rows={data?.fleet ?? []} />
      </Surface>
    </div>
  );
}
