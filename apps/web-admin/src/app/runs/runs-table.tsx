"use client";

import { DataTable, RunStatusBadge } from "@boop/ui";
import { fmtDuration } from "@boop/ui/lib/duration";
import type { AdminRunsResponse } from "@boop/api-client/admin";
import { useRouter } from "next/navigation";
import { useNow } from "../../lib/use-now";

// BOOP-133: the cross-tenant runs table. The tenant cell links into
// the tenant page; the PR cell links to GitHub. A running row's
// duration renders as a live age ("running · 4m") computed at
// render — this is a fetch-on-mount page, not a live one (BOOP-139).
//
// Clicking a row selects it for the inspector beside the table. The
// inspector's "Open the run" leads to the full trace. A split view
// is for comparing runs without losing your place, so the click
// previews and the link navigates.

type Run = AdminRunsResponse["runs"][number];


function runningAge(startedAt: string, now: number | null): string {
  const started = new Date(startedAt).getTime();
  if (Number.isNaN(started)) return "running";
  if (now == null) return "running";
  return `running · ${fmtDuration(Math.max(0, now - started))}`;
}

// BOOP-547: a queued or parked run has no started_at. The time it has
// waited comes from enqueued_at, stamped once when the workflow was
// enqueued.
function waitedLabel(run: Run, now: number | null): string {
  if (!run.enqueued_at || now == null) return "waiting";
  const at = new Date(run.enqueued_at).getTime();
  if (Number.isNaN(at)) return "waiting";
  return `waited · ${fmtDuration(Math.max(0, now - at))}`;
}

// runDurationMs prefers the stamped duration_ms and falls back to
// ended_at - started_at. The receiver deliberately never stamps
// duration_ms on the runner path, so the fallback is the one that
// actually renders — without it a completed run reads "—".
function runDurationMs(run: Run): number | null {
  if (typeof run.duration_ms === "number" && run.duration_ms > 0) return run.duration_ms;
  if (!run.ended_at) return null;
  const ms = new Date(run.ended_at).getTime() - new Date(run.started_at).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

export type RunsTableProps = {
  runs: Run[];
  /** The row the inspector is showing. */
  selectedId?: string | null;
  /** Called with the clicked row. */
  onSelect?(run: Run): void;
};

export function RunsTable({ runs, selectedId = null, onSelect }: RunsTableProps) {
  const router = useRouter();
  // The live age of running rows reads the wall clock — gated
  // behind the mounted clock so SSR and the client's first
  // render agree.
  const now = useNow();
  return (
    <DataTable<Run>
      columns={[
        {
          key: "tenant",
          header: "Tenant",
          value: (r) => r.tenant_id ?? "legacy",
          render: (r) =>
            r.tenant_id ? (
              <a
                href={`/tenants/${r.tenant_id}`}
                onClick={(e) => {
                  e.preventDefault();
                  router.push(`/tenants/${r.tenant_id}`);
                }}
                className="text-primary underline-offset-4 hover:underline"
              >
                {r.tenant_id}
              </a>
            ) : (
              <span className="text-muted-foreground">legacy</span>
            ),
        },
        {
          key: "pr",
          header: "PR",
          value: (r) => `${r.owner}/${r.repo}#${r.pr_number}`,
          render: (r) => (
            <a
              href={`https://github.com/${r.owner}/${r.repo}/pull/${r.pr_number}`}
              target="_blank"
              rel="noreferrer"
              className="text-primary underline-offset-4 hover:underline"
            >
              {r.owner}/{r.repo}#{r.pr_number}
            </a>
          ),
        },
        {
          key: "status",
          header: "Status",
          render: (r) => <RunStatusBadge status={r.status} />,
          value: (r) => r.status,
        },
        {
          key: "duration",
          header: "Duration",
          value: (r) => runDurationMs(r),
          render: (r) => {
            const ms = runDurationMs(r);
            if (ms != null) return fmtDuration(ms);
            if (r.status === "queued" || r.status === "parked") {
              return <span className="text-muted-foreground">{waitedLabel(r, now)}</span>;
            }
            if (r.status === "running") {
              return <span className="text-muted-foreground">{runningAge(r.started_at, now)}</span>;
            }
            return "—";
          },
        },
        {
          key: "cost",
          header: "Cost",
          align: "right",
          value: (r) => r.telemetry?.cost_usd ?? null,
          render: (r) => (r.telemetry?.cost_usd != null ? `$${r.telemetry.cost_usd.toFixed(4)}` : "—"),
        },
        {
          key: "tokens_in",
          header: "Tokens in",
          align: "right",
          value: (r) => r.telemetry?.input_tokens ?? null,
        },
        {
          key: "tokens_out",
          header: "Tokens out",
          align: "right",
          value: (r) => r.telemetry?.output_tokens ?? null,
        },
        {
          key: "model",
          header: "Model",
          value: (r) => r.telemetry?.model ?? "",
          render: (r) => r.telemetry?.model || "—",
        },
        {
          key: "failure_class",
          header: "Failure",
          value: (r) => r.failure_class ?? "",
          render: (r) => r.failure_class || "—",
        },
        {
          key: "started_at",
          header: "Started",
          value: (r) => r.started_at,
          render: (r) => r.started_at.slice(0, 16).replace("T", " "),
        },
      ]}
      rows={runs}
      rowKey={(r) => r.id}
      onRowClick={onSelect}
      isRowSelected={selectedId ? (r) => r.id === selectedId : undefined}
      emptyLabel="No runs match the filters."
      csvFilename="runs.csv"
      defaultSortKey="started_at"
      defaultSortDir="desc"
    />
  );
}
