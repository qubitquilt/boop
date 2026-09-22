"use client";

import { KpiCard } from "@boop/ui";
import type { TenantKpi, TenantRunsResponse } from "@boop/api-client/admin-tenant";
import { useApiData, errorText } from "../../../lib/use-api-data";

// BOOP-286a: the overview tab — KPI cards + the most recent
// runs (the activity feed; the full table is the runs tab).

export function OverviewTab({ tenantId }: { tenantId: string }) {
  const kpis = useApiData<TenantKpi>(`/api/admin/tenants/${encodeURIComponent(tenantId)}/kpis`);
  const runs = useApiData<TenantRunsResponse>(`/api/admin/tenants/${encodeURIComponent(tenantId)}/runs?limit=8`);

  const k = kpis.data;
  const successPct = k?.success_rate != null ? Math.round(k.success_rate * 100) : null;
  return (
    <div>
      {kpis.error ? <p style={errorText}>Failed to load KPIs: {kpis.error}</p> : null}
      <div style={{ display: "flex", gap: "var(--boop-spacing-md)", flexWrap: "wrap" }}>
        <KpiCard label="Reviews today" value={k ? String(k.reviews_today ?? 0) : "—"} />
        <KpiCard label="Success rate" value={successPct != null ? `${successPct}%` : "—"}
          accent={successPct != null && successPct < 80 ? "warn" : "default"} />
        <KpiCard label="Spend this month" value={k ? `$${(k.cost_this_month ?? 0).toFixed(2)}` : "—"}
          accent={k?.monthly_budget_usd && k?.cost_this_month != null && k.cost_this_month > k.monthly_budget_usd ? "bad" : "default"} />
        <KpiCard label="Active members" value={k ? String(k.active_members ?? 0) : "—"} />
      </div>
      <h3>Recent runs</h3>
      {runs.error ? <p style={errorText}>{runs.error}</p> : null}
      {runs.data ? (
        <ul style={{ paddingLeft: "1.2rem", margin: 0 }}>
          {runs.data.runs.map((r) => (
            <li key={r.id} style={{ marginBottom: 4 }}>
              <code>{r.id}</code> — {r.owner}/{r.repo}#{r.pr_number} · {r.status}
              {r.model ? ` · ${r.model}` : ""}
              {r.cost_usd ? ` · $${r.cost_usd.toFixed(4)}` : ""}
            </li>
          ))}
          {runs.data.runs.length === 0 ? <li style={{ color: "var(--boop-color-muted)" }}>No runs yet.</li> : null}
        </ul>
      ) : null}
    </div>
  );
}
