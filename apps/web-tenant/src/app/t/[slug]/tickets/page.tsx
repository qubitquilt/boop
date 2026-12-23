import { notFound } from "next/navigation";
import { ServerApiError, serverGet } from "@/lib/server-api";
import { tenantServerError } from "@/lib/action-error";
import type { TenantTicketsResponse } from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { TicketsLedger } from "./tickets-ledger";

/**
 * The tenant ticket ledger (BOOP-549).
 *
 * Renders the first page server-side and hands filtering and cursor
 * pagination to TicketsLedger. A failed fetch surfaces as an explicit error
 * alert instead of pretending the workspace has no tickets.
 */
export default async function TenantTicketsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);

  let initial: TenantTicketsResponse | null = null;
  let initialError: string | null = null;
  try {
    initial = await serverGet<TenantTicketsResponse>(
      `/api/tenants/${encodeURIComponent(slug)}/tickets?limit=25`,
    );
  } catch (err) {
    if (
      err instanceof ServerApiError &&
      (err.status === 404 || err.status === 403)
    ) {
      notFound();
    }
    initialError = tenantServerError(err, "load tickets");
  }

  return (
    <TicketsLedger
      slug={slug}
      initialTickets={initial?.tickets ?? []}
      initialCursor={initial?.next_cursor ?? null}
      initialError={initialError}
    />
  );
}
