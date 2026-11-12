import Link from "next/link";
import { KpiCard, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { buttonVariants } from "@boop/ui/components/ui/button";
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
    <div className="mx-auto w-full max-w-[1080px] p-[var(--boop-gutter)]">
      {/* wrap: at phone width the action cannot sit beside the title
          block without squeezing the lead copy into a two-word-per-line
          column, so it drops below instead. */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 flex-[1_1_240px]">
          <h2 className="m-0 text-2xl font-semibold tracking-tight text-foreground">
            Welcome
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Platform overview. The system page watches the review fleet.
          </p>
        </div>
        <Link href="/system" className={buttonVariants()}>
          Open system health
        </Link>
      </div>

      {/* auto-fit, not repeat(4, …): four cards across a phone pane means
          four ~60px slivers. minmax(min(100%, 220px), 1fr) keeps each card
          readable and drops to 2x2 then 1-up. */}
      <div className="mb-6 grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-2.5">
        {cards.map((c) => (
          <Link
            key={c.label}
            href={c.href}
            className="text-inherit no-underline"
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
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-4">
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
              className="rounded-md border bg-muted p-4 text-inherit no-underline transition-colors hover:bg-accent"
            >
              <strong className="text-sm font-medium text-foreground">
                {link.title}
              </strong>
              <p className="mt-1 mb-0 text-xs text-muted-foreground">
                {link.detail}
              </p>
            </Link>
          ))}
        </div>
      </Surface>
    </div>
  );
}
