import Link from "next/link";
import { KpiCard } from "@boop/ui";
import type {
  ByTenantResponse,
  KpiBlock,
  TimeSeriesResponse,
} from "@boop/api-client/admin";
import { adminApi } from "../../lib/admin-api";
import { BudgetBar, MixBars, SeriesChart } from "../../lib/charts";
import { LeaderboardTable } from "./leaderboard-table";

// BOOP-287a: the platform metrics page — KPI cards, the
// runs/day series, the per-tenant leaderboard, the error
// budget, and the model mix. Server component; the deep
// dives (/metrics/series, /metrics/errors) add the
// TimeRangePicker.

export const dynamic = "force-dynamic";

type AdminModelMixResponse = {
  buckets?: { model?: string; runs?: number; cost_usd?: number }[];
};

export default async function MetricsPage() {
  const api = await adminApi();
  let kpis: KpiBlock | null = null;
  let series: TimeSeriesResponse | null = null;
  let byTenant: ByTenantResponse | null = null;
  let mix: AdminModelMixResponse | null = null;
  let error: string | null = null;
  try {
    [kpis, series, byTenant, mix] = await Promise.all([
      api.adminMetrics(),
      api.adminSeries("bucket=day"),
      api.adminByTenant(),
      api.adminModelMix().catch(() => null),
    ]);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const successPct = kpis ? Math.round((kpis.success_rate ?? 0) * 100) : null;
  return (
    <div style={{ padding: "1rem" }}>
      <h1 style={{ marginTop: 0 }}>Platform metrics</h1>
      <p style={{ color: "var(--boop-color-muted)" }}>
        Deep dives: <Link href="/metrics/series">series</Link> · <Link href="/metrics/errors">errors</Link>
      </p>
      {error ? <p style={{ color: "var(--boop-accent-bad)" }}>Failed to load: {error}</p> : null}
      {kpis ? (
        <>
          <div style={{ display: "flex", gap: "var(--boop-spacing-md)", flexWrap: "wrap" }}>
            <KpiCard label="Active tenants" value={String(kpis.active_tenants ?? 0)} />
            <KpiCard label="Runs today" value={String(kpis.runs_today ?? 0)} />
            <KpiCard
              label="Success rate"
              value={successPct != null ? `${successPct}%` : "—"}
              accent={successPct != null && successPct < 95 ? "warn" : "default"}
            />
            <KpiCard label="Cost today" value={`$${(kpis.cost_today ?? 0).toFixed(2)}`} />
            <KpiCard label="MRR" value={`$${kpis.mrr ?? 0}`} />
          </div>
          <h3>Error budget</h3>
          <BudgetBar pct={kpis.error_budget_pct ?? 0} />
        </>
      ) : null}
      <h3>Runs per day (errors overlay)</h3>
      {series ? <SeriesChart points={series.points ?? []} overlayErrors /> : null}
      <h3>Model mix (30d)</h3>
      {mix ? (
        <MixBars
          rows={(mix.buckets ?? []).slice(0, 8).map((b) => ({
            label: b.model ?? "unknown",
            value: b.runs ?? 0,
            caption: `$${b.cost_usd?.toFixed(2) ?? "0.00"}`,
          }))}
        />
      ) : null}
      <h3>Per-tenant leaderboard (30d)</h3>
      {byTenant ? <LeaderboardTable rows={byTenant.tenants ?? []} /> : null}
    </div>
  );
}
