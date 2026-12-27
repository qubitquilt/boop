import { notFound } from "next/navigation";
import { ServerApiError, serverGet } from "@/lib/server-api";
import { tenantServerError } from "@/lib/action-error";
import type {
  TenantGoalsResponse,
  TenantReposResponse,
  TenantThemesResponse,
  TenantTicketsResponse,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { TicketsLedger } from "./tickets-ledger";

export default async function TenantTicketsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);

  let initial: TenantTicketsResponse | null = null;
  let initialError: string | null = null;

  const goalsPromise = serverGet<TenantGoalsResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/goals`,
  )
    .then((b) => ({ items: b.goals ?? [], unavailable: false }))
    .catch(() => ({ items: [] as TenantGoalsResponse["goals"], unavailable: true }));
  const themesPromise = serverGet<TenantThemesResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/themes`,
  )
    .then((b) => ({ items: b.themes ?? [], unavailable: false }))
    .catch(() => ({ items: [] as TenantThemesResponse["themes"], unavailable: true }));
  const reposPromise = serverGet<TenantReposResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/repos`,
  )
    .then((b) => ({ items: b.repos ?? [], unavailable: false }))
    .catch(() => ({ items: [] as TenantReposResponse["repos"], unavailable: true }));

  const [goalsResult, themesResult, reposResult] = await Promise.all([
    goalsPromise,
    themesPromise,
    reposPromise,
  ]);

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
      goals={goalsResult.items}
      themes={themesResult.items}
      repos={reposResult.items}
      goalsUnavailable={goalsResult.unavailable}
      themesUnavailable={themesResult.unavailable}
      reposUnavailable={reposResult.unavailable}
    />
  );
}
