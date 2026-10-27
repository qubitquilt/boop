import Link from "next/link";
import { KpiCard, Surface, SurfaceHeaderTitle, Button } from "@boop/ui";
import type { KpiBlock } from "@boop/api-client/admin";
import { adminApi } from "../lib/admin-api";


// Static page title. The page renders as "Welcome" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Welcome" };

// BOOP-141: the home page is real now — the four numbers come
// from the /api/admin/metrics KPI block, each card linking to
// its page. The server-side composition follows the metrics
// page's parallel-fetch pattern including its catch-to-null
// lesson, but a failed section logs in dev instead of
// disappearing silently (the model-mix silent catch once hid
// a broken panel).

export const dynamic = "force-dynamic";

export default async function Page() {
  const api = await adminApi();
  let kpis: KpiBlock | null = null;
  try {
    kpis = await api.adminMetrics();
  } catch (err) {
    if (process.env.NODE_ENV !== "production") {
      console.warn("[home] adminMetrics failed:", err instanceof Error ? err.message : err);
    }
  }
  const successPct = kpis ? Math.round((kpis.success_rate ?? 0) * 100) : null;

  const cards: { label: string; value: string; href: string }[] = [
    { label: "Runs today", value: String(kpis?.runs_today ?? "—"), href: "/runs" },
    {
      label: "Success rate (30d)",
      value: successPct != null ? `${successPct}%` : "—",
      href: "/metrics",
    },
    {
      label: "Spend today",
      value: kpis ? `$${(kpis.cost_today ?? 0).toFixed(2)}` : "—",
      href: "/billing",
    },
    {
      label: "Active tenants",
      value: String(kpis?.active_tenants ?? "—"),
      href: "/tenants",
    },
  ];

  return (
    <div
      style={{
        padding: "var(--boop-gutter)",
        maxWidth: 1080,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          // wrap + gap: at phone width the action button cannot sit
          // beside the title block without squeezing the lead copy
          // into a two-word-per-line column. It drops below instead.
          flexWrap: "wrap",
          gap: "var(--boop-spacing-md)",
          marginBottom: "var(--boop-spacing-xl)",
        }}
      >
        <div style={{ minWidth: 0, flex: "1 1 240px" }}>
          <h2
            style={{
              margin: 0,
              color: "var(--boop-fg-strong)",
              fontSize: "var(--boop-font-size-2xl)",
              fontWeight: 570,
              letterSpacing: "-0.025em",
            }}
          >
            Welcome
          </h2>
          <p
            style={{
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-sm)",
              marginTop: 5,
            }}
          >
            Platform overview. The system page watches the review fleet.
          </p>
        </div>
        <Link href="/system" style={{ textDecoration: "none" }}>
          <Button variant="primary">Open system health</Button>
        </Link>
      </div>

      <div
        style={{
          display: "grid",
          // auto-fit, not repeat(4, …): four KPI cards across a phone pane
          // means four ~60px slivers. minmax(min(100%, 220px), 1fr))
          // keeps each card readable and drops to 2x2 then 1-up.
          gridTemplateColumns:
            "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
          gap: 10,
          marginBottom: "var(--boop-spacing-xl)",
        }}
      >
        {cards.map((c) => (
          <Link
            key={c.label}
            href={c.href}
            style={{ textDecoration: "none", color: "inherit" }}
          >
            <KpiCard label={c.label} value={c.value} />
          </Link>
        ))}
      </div>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Boop platform"
            subtitle="Quick links into the surfaces you reach most"
          />
        }
        padding="var(--boop-spacing-lg)"
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
            gap: "var(--boop-spacing-md)",
          }}
        >
          {[
            { href: "/tenants", title: "Tenants", detail: "List, drill in, configure." },
            { href: "/runs", title: "Runs", detail: "Every run, cross-tenant." },
            { href: "/system", title: "System", detail: "Health, stuck runs, fleet." },
            { href: "/metrics", title: "Metrics", detail: "Runs, cost, errors." },
            { href: "/audit", title: "Audit", detail: "Platform event log." },
            { href: "/billing", title: "Billing", detail: "Spend per tenant." },
            { href: "/settings", title: "Settings", detail: "Admins, flags, personas." },
          ].map((link) => (
            <Link
              key={link.href}
              href={link.href}
              style={{
                textDecoration: "none",
                color: "inherit",
                border: "1px solid var(--boop-border)",
                borderRadius: "var(--boop-radius)",
                padding: "var(--boop-spacing-md)",
                background: "var(--boop-surface-2)",
              }}
            >
              <strong
                style={{
                  color: "var(--boop-fg)",
                  fontSize: "var(--boop-font-size-sm)",
                  fontWeight: 550,
                }}
              >
                {link.title}
              </strong>
              <p
                style={{
                  color: "var(--boop-fg-muted)",
                  fontSize: "var(--boop-font-size-2xs)",
                  margin: "4px 0 0",
                }}
              >
                {link.detail}
              </p>
            </Link>
          ))}
        </div>
      </Surface>
    </div>
  );
}
