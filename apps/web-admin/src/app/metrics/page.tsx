import Link from "next/link";
import { KpiCard, Surface, SurfaceHeaderTitle, SpendingBar } from "@boop/ui";
import type {
  ByTenantResponse,
  KpiBlock,
  TimeSeriesResponse,
} from "@boop/api-client/admin";
import { adminApi } from "../../lib/admin-api";
import { MixBars, SeriesChart } from "../../lib/charts";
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

function BudgetBar({ pct }: { pct: number }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const color =
    clamped <= 25
      ? "var(--boop-accent-bad)"
      : clamped <= 50
        ? "var(--boop-accent-warn)"
        : "var(--boop-accent-good)";
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        maxWidth: 420,
      }}
    >
      <SpendingBar
        value={clamped / 100}
        color={color}
        height={12}
        trackColor="var(--boop-border)"
      />
      <p
        style={{
          color: "var(--boop-fg-muted)",
          fontSize: "var(--boop-font-size-xs)",
          margin: 0,
        }}
      >
        {clamped.toFixed(0)}% of the 95%-success error budget remains
      </p>
    </div>
  );
}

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
    <div
      style={{
        padding: "var(--boop-spacing-xl) var(--boop-spacing-2xl)",
        maxWidth: 1280,
        margin: "0 auto",
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-xl)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--boop-spacing-md)",
          color: "var(--boop-fg-muted)",
          fontSize: "var(--boop-font-size-xs)",
        }}
      >
        <span>Deep dives:</span>
        <Link
          href="/metrics/series"
          style={{ color: "var(--boop-accent-on-soft)" }}
        >
          series
        </Link>
        <span>·</span>
        <Link
          href="/metrics/errors"
          style={{ color: "var(--boop-accent-on-soft)" }}
        >
          errors
        </Link>
      </div>
      {error ? (
        <p
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          Failed to load: {error}
        </p>
      ) : null}
      {kpis ? (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: 10,
          }}
        >
          <KpiCard
            label="Active tenants"
            value={String(kpis.active_tenants ?? 0)}
          />
          <KpiCard label="Runs today" value={String(kpis.runs_today ?? 0)} />
          <KpiCard
            label="Success rate"
            value={successPct != null ? `${successPct}%` : "—"}
            accent={successPct != null && successPct < 95 ? "warn" : "default"}
          />
          <KpiCard
            label="Cost today"
            value={`$${(kpis.cost_today ?? 0).toFixed(2)}`}
          />
          <KpiCard label="MRR" value={`$${kpis.mrr ?? 0}`} />
        </div>
      ) : null}
      {kpis ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Error budget"
              subtitle="95% success target over a rolling window"
            />
          }
        >
          <BudgetBar pct={kpis.error_budget_pct ?? 0} />
        </Surface>
      ) : null}
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Runs per day"
            subtitle="Errors overlay (red)"
          />
        }
      >
        {series ? <SeriesChart points={series.points ?? []} overlayErrors /> : null}
      </Surface>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Model mix (30d)"
            subtitle="Per-model runs and cost"
          />
        }
      >
        {mix ? (
          <MixBars
            rows={(mix.buckets ?? []).slice(0, 8).map((b) => ({
              label: b.model ?? "unknown",
              value: b.runs ?? 0,
              caption: `$${b.cost_usd?.toFixed(2) ?? "0.00"}`,
            }))}
          />
        ) : null}
      </Surface>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Per-tenant leaderboard (30d)"
            subtitle="Top tenants by activity"
          />
        }
      >
        {byTenant ? <LeaderboardTable rows={byTenant.tenants ?? []} /> : null}
      </Surface>
    </div>
  );
}
