"use client";

import { Bleed, KpiCard, Surface, SurfaceHeaderTitle, RunStatusBadge, budgetUsage } from "@boop/ui";
import Link from "next/link";
import type {
  TenantKpi,
  TenantRunsResponse,
} from "@boop/api-client/admin-tenant";
import { useApiData } from "../../../lib/use-api-data";

// BOOP-43: the overview tab — KPI cards + the most recent
// runs (the activity feed; the full table is the runs tab).

export function OverviewTab({ tenantId }: { tenantId: string }) {
  const kpis = useApiData<TenantKpi>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/kpis`,
  );
  const runs = useApiData<TenantRunsResponse>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/runs?limit=8`,
  );

  const k = kpis.data;
  const successPct =
    k?.success_rate != null ? Math.round(k.success_rate * 100) : null;
  const spendUsage =
    k?.monthly_budget_usd != null && k.cost_this_month != null
      ? budgetUsage(k.cost_this_month, k.monthly_budget_usd)
      : null;
  return (
    <div className="flex flex-col gap-6">
      {kpis.error ? (
        <p className="text-sm text-destructive">Failed to load KPIs: {kpis.error}</p>
      ) : null}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-2.5">
        <KpiCard
          label="Reviews today"
          value={k ? String(k.reviews_today ?? 0) : "—"}
        />
        <KpiCard
          label="Success rate"
          value={successPct != null ? `${successPct}%` : "—"}
          accent={successPct != null && successPct < 80 ? "warn" : "default"}
        />
        <KpiCard
          label="Spend this month"
          value={k ? `$${(k.cost_this_month ?? 0).toFixed(2)}` : "—"}
          accent={
            spendUsage?.state === "over"
              ? "bad"
              : spendUsage?.state === "warning"
                ? "warn"
                : "default"
          }
        />
        <KpiCard
          label="Active members"
          value={k ? String(k.active_members ?? 0) : "—"}
        />
      </div>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Recent runs"
            subtitle="The last 8 review jobs"
          />
        }
      >
        <Bleed>
        {runs.error ? (
          <p className="px-4 text-sm text-destructive">{runs.error}</p>
        ) : null}
        {runs.data ? (
          <div className="flex flex-col">
            {runs.data.runs.map((r) => (
              <div
                key={r.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-4 py-2.5 text-sm text-muted-foreground"
              >
                <code className="font-mono text-xs">
                  {r.id}
                </code>
                <span>
                  <Link
                    href={`/tenants/${encodeURIComponent(tenantId)}/runs`}
                    className="min-w-0 text-foreground hover:underline"
                  >
                    {r.owner}/{r.repo}#{r.pr_number}
                  </Link>
                  {r.model ? (
                    <span className="ms-1.5 text-xs text-muted-foreground">
                      · {r.model}
                    </span>
                  ) : null}
                </span>
                <span className="ms-auto inline-flex items-center justify-end gap-1.5">
                  <RunStatusBadge status={r.status} />
                  {r.cost_usd ? (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      ${r.cost_usd.toFixed(4)}
                    </span>
                  ) : null}
                </span>
              </div>
            ))}
            {runs.data.runs.length === 0 ? (
              <div className="p-6 text-center text-sm text-muted-foreground">No runs yet.</div>
            ) : null}
          </div>
        ) : null}
        </Bleed>
      </Surface>
    </div>
  );
}
