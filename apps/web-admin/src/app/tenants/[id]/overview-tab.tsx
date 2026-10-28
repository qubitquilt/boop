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
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-xl)" }}>
      {kpis.error ? (
        <p
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          Failed to load KPIs: {kpis.error}
        </p>
      ) : null}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
          gap: 10,
        }}
      >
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
          <p
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
            }}
          >
            {runs.error}
          </p>
        ) : null}
        {runs.data ? (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
            }}
          >
            {runs.data.runs.map((r) => (
              <div
                key={r.id}
                style={{
                  display: "grid",
                  gridTemplateColumns: "90px 1fr 110px",
                  alignItems: "center",
                  gap: "var(--boop-spacing-md)",
                  padding: "10px var(--boop-surface-inset)",
                  borderBottom: "1px solid var(--boop-border-soft)",
                  fontSize: "var(--boop-font-size-sm)",
                  color: "var(--boop-fg-soft)",
                }}
              >
                <code
                  style={{
                    color: "var(--boop-fg-soft)",
                    fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                    fontSize: "var(--boop-font-size-2xs)",
                  }}
                >
                  {r.id}
                </code>
                <span>
                  <Link
                    href={`/tenants/${encodeURIComponent(tenantId)}/runs`}
                    style={{ color: "inherit", textDecoration: "none" }}
                  >
                    {r.owner}/{r.repo}#{r.pr_number}
                  </Link>
                  {r.model ? (
                    <span
                      style={{
                        color: "var(--boop-fg-faint)",
                        fontSize: "var(--boop-font-size-2xs)",
                        marginLeft: 6,
                      }}
                    >
                      · {r.model}
                    </span>
                  ) : null}
                </span>
                <span
                  style={{
                    display: "inline-flex",
                    gap: 6,
                    alignItems: "center",
                    justifyContent: "flex-end",
                  }}
                >
                  <RunStatusBadge status={r.status} />
                  {r.cost_usd ? (
                    <span
                      style={{
                        color: "var(--boop-fg-muted)",
                        fontSize: "var(--boop-font-size-2xs)",
                      }}
                    >
                      ${r.cost_usd.toFixed(4)}
                    </span>
                  ) : null}
                </span>
              </div>
            ))}
            {runs.data.runs.length === 0 ? (
              <div
                style={{
                  padding: "var(--boop-spacing-xl)",
                  color: "var(--boop-fg-faint)",
                  fontSize: "var(--boop-font-size-sm)",
                  textAlign: "center",
                }}
              >
                No runs yet.
              </div>
            ) : null}
          </div>
        ) : null}
        </Bleed>
      </Surface>
    </div>
  );
}
