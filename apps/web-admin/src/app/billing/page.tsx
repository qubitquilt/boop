import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { components } from "@boop/api-client";
import { adminApi } from "../../lib/admin-api";
import { BillingTable } from "./billing-table";

// BOOP-287d: the billing overview — BillingRow per tenant
// with spend-vs-budget bars and the Stripe stub columns
// (link-outs when the stub ids are non-empty).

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
  return (
    <div
      style={{
        padding: "var(--boop-spacing-xl) var(--boop-spacing-2xl)",
        maxWidth: 1280,
        margin: "0 auto",
      }}
    >
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Billing"
            subtitle={
              error
                ? `Failed to load: ${error}`
                : "Spend per tenant this month"
            }
          />
        }
      >
        <BillingTable rows={data?.tenants ?? []} />
      </Surface>
    </div>
  );
}
