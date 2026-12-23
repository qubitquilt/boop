import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Badge,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { Ticket } from "@boop/api-client/tenant";
import {
  ticketCoordinate,
  ticketDisplayTitle,
  ticketSourceLabel,
  ticketStateBadgeVariant,
  ticketStateLabel,
  ticketStateReason,
} from "@/lib/tickets";

/**
 * Overview "Not adopted" band (BOOP-549).
 *
 * Shows tickets that arrived without a goal attached so a tenant can open
 * one and adopt it onto a goal. Renders nothing at all when the lookup
 * succeeded and the list is empty, and degrades explicitly when the fetch
 * failed so an outage never looks like an empty inbox.
 */
export function NotAdoptedBand({
  slug,
  tickets,
  unavailable,
}: {
  slug: string;
  tickets: Ticket[];
  unavailable: boolean;
}) {
  if (!unavailable && tickets.length === 0) {
    return null;
  }

  const baseHref = `/t/${encodeURIComponent(slug)}/tickets`;

  return (
    <section aria-label="Not adopted" data-testid="not-adopted-band">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Not adopted"
            subtitle="Work items that arrived without a goal"
          />
        }
        actions={
          <Link
            href={baseHref}
            className="text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
          >
            View all tickets
          </Link>
        }
      >
        {unavailable ? (
          <Alert variant="destructive">
            <AlertDescription className="flex flex-wrap items-center gap-2">
              We could not load unadopted tickets.
              <Link
                href={baseHref}
                className="font-medium underline underline-offset-4 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
              >
                Open tickets
              </Link>
            </AlertDescription>
          </Alert>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {tickets.map((ticket) => {
              const reason = ticketStateReason(ticket.state);
              const coord = ticketCoordinate(ticket);
              const title = ticketDisplayTitle(ticket);
              return (
                <li key={ticket.id} className="min-w-0 py-3 first:pt-0 last:pb-0">
                  <Link
                    href={`${baseHref}/${encodeURIComponent(ticket.id)}`}
                    className="flex min-w-0 flex-col gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                  >
                    <span className="min-w-0 break-words text-sm font-medium text-foreground hover:text-primary">
                      {title}
                    </span>
                    <span className="flex min-w-0 flex-wrap items-center gap-2">
                      <Badge variant={ticketStateBadgeVariant(ticket.state)}>
                        {ticketStateLabel(ticket.state)}
                      </Badge>
                      <span className="text-xs text-muted-foreground">
                        {ticketSourceLabel(ticket.source)}
                      </span>
                      <span className="break-all font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                        {coord}
                      </span>
                    </span>
                    {reason ? (
                      <span className="text-xs text-muted-foreground">
                        {reason}
                      </span>
                    ) : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </Surface>
    </section>
  );
}
