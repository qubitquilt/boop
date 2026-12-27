import Link from "next/link";
import { KpiCard, PageHeader, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { buttonVariants } from "@boop/ui/components/ui/button";
import type { KpiBlock } from "@boop/api-client/admin";
import { adminApi } from "../lib/admin-api";

export const metadata = { title: "Welcome" };

export const dynamic = "force-dynamic";

const QUICK_LINKS = [
  { href: "/tenants", title: "Tenants", detail: "List, drill in, configure." },
  { href: "/queue", title: "Queue", detail: "Waiting and parked review jobs." },
  { href: "/runs", title: "Runs", detail: "Every run, cross-tenant." },
  { href: "/system", title: "System", detail: "Health, stuck runs, fleet." },
  { href: "/metrics", title: "Metrics", detail: "Runs, cost, errors." },
  { href: "/retrospectives", title: "Retrospectives", detail: "Effectiveness by stratum." },
  { href: "/audit", title: "Audit", detail: "Platform event log." },
  { href: "/billing", title: "Billing", detail: "Spend per tenant." },
  { href: "/settings", title: "Settings", detail: "Profiles, flags, admins, brand." },
] as const;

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
    <div className="mx-auto flex w-full max-w-[1080px] flex-col gap-6 p-[var(--boop-gutter)]">
      <PageHeader
        title="Platform overview"
        subtitle="Fleet throughput, active tenants, and review health at a glance."
        actions={
          <Link href="/system" className={buttonVariants()}>
            Open system health
          </Link>
        }
      />

      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-2.5">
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
          {QUICK_LINKS.map((link) => (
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
