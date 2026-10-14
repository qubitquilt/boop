"use client";

import { DataTable, RunStatusBadge } from "@boop/ui";
import type { AdminRunsResponse } from "@boop/api-client/admin";
import { useRouter } from "next/navigation";
import { useNow } from "../../lib/use-now";

// BOOP-133: the cross-tenant runs table. Rows link into the
// run detail; the tenant cell links into the tenant page; the
// PR cell links to GitHub. A running row's duration renders
// as a live age ("running · 4m") computed at render — this is
// a fetch-on-mount page, not a live one (BOOP-139).

type Run = AdminRunsResponse["runs"][number];

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

function runningAge(startedAt: string, now: number | null): string {
  const started = new Date(startedAt).getTime();
  if (Number.isNaN(started)) return "running";
  if (now == null) return "running";
  return `running · ${fmtDuration(Math.max(0, now - started))}`;
}

export function RunsTable({ runs }: { runs: Run[] }) {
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
                style={{ color: "var(--boop-accent)" }}
              >
                {r.tenant_id}
              </a>
            ) : (
              <span style={{ color: "var(--boop-fg-muted)" }}>legacy</span>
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
              style={{ color: "var(--boop-accent)" }}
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
          value: (r) => r.duration_ms ?? null,
          render: (r) =>
            r.duration_ms != null ? (
              fmtDuration(r.duration_ms)
            ) : r.status === "running" ? (
              <span style={{ color: "var(--boop-fg-muted)" }}>{runningAge(r.started_at, now)}</span>
            ) : (
              "—"
            ),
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
      onRowClick={(r) => router.push(`/runs/${encodeURIComponent(r.id)}`)}
      emptyLabel="No runs match the filters."
      csvFilename="runs.csv"
    />
  );
}
