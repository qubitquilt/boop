import { notFound } from "next/navigation";
import { ServerApiError, serverGet } from "@/lib/server-api";
import type {
  TenantGoalsResponse,
  TenantThemesResponse,
  TenantTicketDetailResponse,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { TicketDetailClient } from "./ticket-detail-client";

export const metadata = { title: "Ticket detail" };

/**
 * Ticket detail and adoption flow (BOOP-549).
 *
 * Cross-tenant or unknown tickets return 404 from the receiver and render
 * notFound(). Themes are optional context for the adopt form, so a theme
 * lookup failure falls back to manual theme ID entry instead of hiding the
 * ticket.
 */
export default async function TenantTicketDetailPage(props: {
  params: Promise<{ slug: string; ticketId: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  const ticketId = decodeUrlSegment(params.ticketId);

  const themesPromise = serverGet<TenantThemesResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/themes`,
  )
    .then((body) => ({ themes: body.themes, unavailable: false }))
    .catch(() => ({ themes: [], unavailable: true }));

  const goalsPromise = serverGet<TenantGoalsResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/goals`,
  )
    .then((body) => ({ goals: body.goals, unavailable: false }))
    .catch(() => ({ goals: [], unavailable: true }));

  let detail: TenantTicketDetailResponse;
  let themesResult: {
    themes: TenantThemesResponse["themes"];
    unavailable: boolean;
  };
  let goalsResult: {
    goals: TenantGoalsResponse["goals"];
    unavailable: boolean;
  };
  try {
    [detail, themesResult, goalsResult] = await Promise.all([
      serverGet<TenantTicketDetailResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(ticketId)}`,
      ),
      themesPromise,
      goalsPromise,
    ]);
  } catch (err) {
    if (
      err instanceof ServerApiError &&
      (err.status === 404 || err.status === 403)
    ) {
      notFound();
    }
    throw err;
  }

  return (
    <TicketDetailClient
      slug={slug}
      initialTicket={detail.ticket}
      initialAdoptions={detail.adoptions}
      initialLineage={detail.lineage}
      themes={themesResult.themes}
      themesUnavailable={themesResult.unavailable}
      goals={goalsResult.goals}
      goalsUnavailable={goalsResult.unavailable}
    />
  );
}
