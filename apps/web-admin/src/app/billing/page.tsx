import { Alert, AlertDescription, KpiCard, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { components } from "@boop/api-client";
import { adminApi } from "../../lib/admin-api";
import { BillingTable } from "./billing-table";

export const metadata = { title: "Billing" };

export const dynamic = "force-dynamic";

type BillingResponse = components["schemas"]["BillingResponse"];

export default async function BillingPage() {
  let data: BillingResponse | null = null;
  let error: string | null = null;
  try {
    data = await (await adminApi()).adminBilling();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const rows = data?.tenants ?? [];
  const totalMrr = rows.reduce((sum, r) => sum + (r.monthly_price_usd ?? 0), 0);
  const totalSpend = rows.reduce((sum, r) => sum + (r.spend_this_month_usd ?? 0), 0);
  const activeCount = rows.filter((r) => !r.paused).length;
  const pausedCount = rows.length - activeCount;

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 p-[var(--boop-gutter)]">
      {error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>Failed to load billing: {error}</AlertDescription>
        </Alert>
      ) : null}
      {data ? (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-2.5">
          <KpiCard label="Monthly recurring revenue" value={`$${totalMrr.toFixed(0)}`} />
          <KpiCard label="Spend this month" value={`$${totalSpend.toFixed(2)}`} />
          <KpiCard
            label="Active / paused tenants"
            value={`${activeCount} / ${pausedCount}`}
          />
        </div>
      ) : null}
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Billing"
            subtitle="Spend per tenant this month"
          />
        }
      >
        <BillingTable rows={rows} />
      </Surface>
    </div>
  );
}
