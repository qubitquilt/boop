import Link from "next/link";
import { notFound } from "next/navigation";
import { KpiCard, RunStatusBadge } from "@boop/ui";
import { serverGet, ServerApiError } from "@/lib/server-api";
import type {
  TenantConfig,
  TenantKpi,
  TenantRunsResponse,
  TenantSummary,
} from "@boop/api-client/tenant";

/**
 * BOOP-280c / D5: the tenant home. Three parallel server
 * fetches — config (persona display for the header), KPIs
 * (four cards), and the recent runs feed — all through the
 * same-origin proxy with the session cookie forwarded.
 */

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1.25rem" };
const cards: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "1rem" };
const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.875rem" };
const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const td: React.CSSProperties = { borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const link: React.CSSProperties = { color: "inherit", textDecoration: "none" };

function fmtUSD(v: number): string {
  return `$${v.toFixed(2)}`;
}

export default async function TenantHome(props: { params: Promise<{ slug: string }> }) {
  const params = await props.params;
  const slug = decodeURIComponent(params.slug);
  let summary, config, kpis, runs;
  try {
    [summary, config, kpis, runs] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      serverGet<TenantConfig>(`/api/tenants/${encodeURIComponent(slug)}/config`),
      serverGet<TenantKpi>(`/api/tenants/${encodeURIComponent(slug)}/kpis`),
      serverGet<TenantRunsResponse>(`/api/tenants/${encodeURIComponent(slug)}/runs?limit=10`),
    ]);
  } catch (err) {
    // Review F4: an unknown tenant is an honest 404; any
    // other failure falls through to the error boundary.
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403)) notFound();
    throw err;
  }

  const personaName =
    config.persona && typeof config.persona === "object" && !Array.isArray(config.persona)
      ? String((config.persona as Record<string, unknown>)["name"] ?? "")
      : "";
  const budget = kpis.monthly_budget_usd > 0 ? ` / ${fmtUSD(kpis.monthly_budget_usd)} budget` : "";

  return (
    <div style={page}>
      <header>
        <h1 style={{ margin: 0, fontSize: "1.3rem" }}>
          {personaName ? personaName : summary.display_name}
        </h1>
        {personaName ? <p style={{ margin: "0.25rem 0 0", color: "var(--boop-color-fg-muted, #666)" }}>{summary.display_name}</p> : null}
      </header>

      <section style={cards} aria-label="Key metrics">
        <KpiCard
          label="Reviews today"
          value={kpis.reviews_today}
          delta={{ pct: 0, direction: "flat", caption: `limit ${kpis.daily_review_limit}` }}
          accent={kpis.daily_review_limit > 0 && kpis.reviews_today >= kpis.daily_review_limit ? "bad" : "default"}
        />
        <KpiCard
          label="Success rate"
          value={`${Math.round(kpis.success_rate * 100)}%`}
          accent={kpis.success_rate >= 0.95 ? "good" : kpis.success_rate >= 0.85 ? "warn" : "bad"}
        />
        <KpiCard label="Cost this month" value={fmtUSD(kpis.cost_this_month)} delta={{ pct: 0, direction: "flat", caption: budget }} />
        <KpiCard label="Active members" value={kpis.active_members} />
      </section>

      <section>
        <h2 style={{ fontSize: "1.05rem", margin: "0 0 0.5rem" }}>Recent runs</h2>
        <table style={table}>
          <thead>
            <tr>
              <th style={th}>PR</th>
              <th style={th}>Status</th>
              <th style={th}>Model</th>
              <th style={th}>Cost</th>
              <th style={th}>Started</th>
            </tr>
          </thead>
          <tbody>
            {runs.runs.map((run) => (
              <tr key={run.id}>
                <td style={td}>
                  <Link href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`} style={link}>
                    {run.owner}/{run.repo}#{run.pr_number}
                  </Link>
                </td>
                <td style={td}>
                  <RunStatusBadge status={run.status} />
                </td>
                <td style={td}>{run.model || "—"}</td>
                <td style={td}>{fmtUSD(run.cost_usd)}</td>
                <td style={td}>{new Date(run.started_at).toLocaleString()}</td>
              </tr>
            ))}
            {runs.runs.length === 0 ? (
              <tr>
                <td style={td} colSpan={5}>
                  No runs yet — open a PR with the BoopPr GitHub App installed, or trigger one from the{" "}
                  <Link href={`/t/${encodeURIComponent(slug)}/prs`} style={link}>
                    PRs feed
                  </Link>
                  .
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </section>
    </div>
  );
}
