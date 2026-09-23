import { notFound } from "next/navigation";
import { serverGet, ServerApiError } from "@/lib/server-api";
import { fmtUSD } from "@/lib/client-api";
import type { TenantKpi, TenantSummary } from "@boop/api-client/tenant";

/**
 * BOOP-285c / D5: the billing view. Plan card from
 * getTenantSummary (plan + PlanLimits), usage progress from
 * getTenantKPIs (cost vs budget, reviews today vs daily
 * limit). Invoices are an empty-state placeholder (Stripe
 * is a stub per BOOP-260); "Manage payment" links to # with
 * a title pointing at the follow-up.
 */

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1.5rem", maxWidth: 720 };
const card: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "1rem",
  display: "flex",
  flexDirection: "column",
  gap: "0.6rem",
};
const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "0.75rem" };
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)", fontSize: "0.8rem" };
const barOuter: React.CSSProperties = { height: 10, background: "var(--boop-status-neutral-bg, #eee)", borderRadius: 5, overflow: "hidden" };

function Meter({ ratio, warn = 0.8 }: { ratio: number; warn?: number }) {
  const pct = Math.min(ratio, 1);
  const color = ratio >= 1 ? "var(--boop-accent-bad)" : ratio >= warn ? "var(--boop-accent-warn)" : "var(--boop-accent-good)";
  return (
    <div style={barOuter}>
      <div style={{ width: `${Math.round(pct * 100)}%`, height: "100%", background: color }} />
    </div>
  );
}

export default async function TenantBillingPage(props: { params: Promise<{ slug: string }> }) {
  const params = await props.params;
  const slug = decodeURIComponent(params.slug);
  // Review F4: unknown tenant / membership miss → branded
  // not-found; other failures bubble to the error boundary.
  let summary: TenantSummary;
  let kpis: TenantKpi;
  try {
    [summary, kpis] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      serverGet<TenantKpi>(`/api/tenants/${encodeURIComponent(slug)}/kpis`),
    ]);
  } catch (err) {
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403)) notFound();
    throw err;
  }

  const costRatio = kpis.monthly_budget_usd > 0 ? kpis.cost_this_month / kpis.monthly_budget_usd : 0;
  const dailyRatio = kpis.daily_review_limit > 0 ? kpis.reviews_today / kpis.daily_review_limit : 0;

  return (
    <div style={page}>
      <h1 style={{ fontSize: "1.2rem", margin: 0 }}>Billing</h1>

      <section style={card}>
        <h2 style={{ margin: 0, fontSize: "1rem", textTransform: "capitalize" }}>Plan: {summary.plan}</h2>
        <div style={grid}>
          <div>
            <div style={muted}>Priority class</div>
            <strong>{summary.plan_limits.priority_class}</strong>
          </div>
          <div>
            <div style={muted}>Storage quota</div>
            <strong>{summary.plan_limits.storage_quota_gb} GB</strong>
          </div>
          <div>
            <div style={muted}>Daily review limit</div>
            <strong>{summary.plan_limits.daily_review_limit}</strong>
          </div>
          <div>
            <div style={muted}>Monthly review limit</div>
            <strong>{summary.plan_limits.monthly_review_limit}</strong>
          </div>
        </div>
        {summary.paused ? <p style={{ color: "var(--boop-status-failed-fg, #a02020)" }}>This tenant is paused.</p> : null}
      </section>

      <section style={card}>
        <h2 style={{ margin: 0, fontSize: "1rem" }}>Usage this month</h2>
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.85rem" }}>
            <span>Spend</span>
            <span>
              {fmtUSD(kpis.cost_this_month)}
              {kpis.monthly_budget_usd > 0 ? ` / ${fmtUSD(kpis.monthly_budget_usd)}` : ""}
            </span>
          </div>
          <Meter ratio={costRatio} />
        </div>
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.85rem" }}>
            <span>Reviews today</span>
            <span>
              {kpis.reviews_today} / {kpis.daily_review_limit}
            </span>
          </div>
          <Meter ratio={dailyRatio} />
        </div>
        <span style={muted}>Active members: {kpis.active_members}</span>
      </section>

      <section style={card}>
        <h2 style={{ margin: 0, fontSize: "1rem" }}>Invoices</h2>
        <p style={{ ...muted, margin: 0 }}>
          No invoices yet — payment integration is on the platform roadmap (the Stripe surface is stubbed until the
          billing follow-up lands).
        </p>
        <a
          href="#"
          title="Stripe portal lands with the BOOP-260 billing follow-up"
          onClick={undefined}
          style={{ color: "var(--boop-color-fg-muted, #666)", cursor: "default", textDecoration: "underline" }}
        >
          Manage payment
        </a>
      </section>
    </div>
  );
}
