"use client";

import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  EmptyState,
  LoadMoreButton,
  PageContainer,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { Ticket, TicketState } from "@boop/api-client/tenant";
import { tenantApi } from "@/lib/client-api";
import { tenantActionError } from "@/lib/action-error";
import {
  ACCEPTANCE_RESULT_EMPTY_LABEL,
  LINKED_PRS_EMPTY_LABEL,
  PLAN_ITEM_EMPTY_LABEL,
  TICKET_STATES,
  TICKET_STATE_LABELS,
  ticketCoordinate,
  ticketDisplayTitle,
  ticketSourceLabel,
  ticketStateBadgeVariant,
  ticketStateLabel,
  ticketStateReason,
} from "@/lib/tickets";
import { useCursorFeed } from "@/lib/use-cursor-feed";
import { FeedList } from "@/app/_components/feed-list";

type AdoptionFilter = "all" | "not_adopted";

type TicketQuery = {
  adoption: AdoptionFilter;
  state: TicketState | "";
};

const initialQuery: TicketQuery = {
  adoption: "all",
  state: "",
};

function queryToKey(query: TicketQuery): string {
  const params = new URLSearchParams();
  if (query.adoption === "not_adopted") params.set("adopted", "false");
  if (query.state) params.set("state", query.state);
  return params.toString();
}

export function TicketsLedger({
  slug,
  initialTickets,
  initialCursor,
  initialError,
}: {
  slug: string;
  initialTickets: Ticket[];
  initialCursor: string | null;
  initialError: string | null;
}) {
  const {
    query,
    setQuery,
    clear: clearFilters,
    items: tickets,
    cursor,
    error,
    loading,
    reload,
    loadMore,
  } = useCursorFeed<Ticket, TicketQuery>({
    initialItems: initialTickets,
    initialCursor,
    initialError,
    initialQuery,
    identity: slug,
    queryToKey,
    fetchPage: async (snapshot, nextCursor) => {
      const body = await tenantApi().listTenantTickets(slug, {
        adopted: snapshot.adoption === "not_adopted" ? false : undefined,
        state: snapshot.state || undefined,
        cursor: nextCursor ?? undefined,
        limit: 25,
      });
      return { items: body.tickets, nextCursor: body.next_cursor ?? null };
    },
    errorFor: (err) => tenantActionError(err, "load tickets"),
  });

  const hasFilters = query.adoption !== "all" || Boolean(query.state);
  const baseHref = `/t/${encodeURIComponent(slug)}/tickets`;

  return (
    <PageContainer gap="gap-4">
      {error ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {error}
            <Button variant="secondary" size="sm" onClick={reload}>
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Tickets"
            subtitle={
              loading && tickets.length === 0
                ? "Loading..."
                : error && tickets.length === 0
                  ? "Unavailable"
                  : `${tickets.length} ${cursor ? "+ more" : "total"}`
            }
          />
        }
        actions={
          hasFilters ? (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              Clear filters
            </Button>
          ) : undefined
        }
      >
        <div className="flex flex-wrap items-center gap-2 pb-4">
          <Select
            value={query.adoption}
            onValueChange={(value) =>
              setQuery((prev) => ({
                ...prev,
                adoption: value === "not_adopted" ? "not_adopted" : "all",
              }))
            }
          >
            <SelectTrigger
              aria-label="Filter by adoption"
              className="w-full sm:w-[180px]"
            >
              <SelectValue placeholder="All tickets" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="all">All</SelectItem>
                <SelectItem value="not_adopted">Not adopted</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>

          <Select
            value={query.state || "all"}
            onValueChange={(value) =>
              setQuery((prev) => ({
                ...prev,
                state: value === "all" ? "" : (value as TicketState),
              }))
            }
          >
            <SelectTrigger
              aria-label="Filter by state"
              className="w-full sm:w-[180px]"
            >
              <SelectValue placeholder="All states" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="all">All states</SelectItem>
                {TICKET_STATES.map((state) => (
                  <SelectItem key={state} value={state}>
                    {TICKET_STATE_LABELS[state]}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>

        {loading && tickets.length === 0 ? (
          <div className="flex flex-col gap-2" aria-busy>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-14 w-full" />
            ))}
          </div>
        ) : error && tickets.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Tickets could not be loaded. Use Try again above to retry.
          </p>
        ) : tickets.length === 0 ? (
          <EmptyState
            title={
              hasFilters ? "No tickets match these filters." : "No tickets yet."
            }
            description={
              hasFilters
                ? "Clear the filters to see every ticket in this workspace."
                : "GitHub issues, Linear issues, and authored work items will appear here."
            }
            action={
              hasFilters ? (
                <Button variant="ghost" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <FeedList
            rows={tickets}
            rowKey={(ticket) => ticket.id}
            titleKey="title"
            tableClassName="min-w-[960px]"
            columns={[
              {
                key: "title",
                header: "Ticket",
                className: "min-w-[260px]",
                render: (ticket, _index, layout) => {
                  const title = ticketDisplayTitle(ticket);
                  const coord = ticketCoordinate(ticket);
                  const excerpt = ticket.body.trim();
                  return (
                    <div className="flex min-w-0 flex-col gap-1">
                      <Link
                        href={`${baseHref}/${encodeURIComponent(ticket.id)}`}
                        className={
                          layout === "desktop"
                            ? "block max-w-[380px] truncate font-medium text-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                            : "block min-w-0 break-words font-medium text-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                        }
                      >
                        {title}
                      </Link>
                      <span className="break-all font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                        {coord}
                      </span>
                      {excerpt ? (
                        <span className="line-clamp-2 min-w-0 break-words text-xs font-normal text-muted-foreground">
                          {excerpt}
                        </span>
                      ) : null}
                    </div>
                  );
                },
              },
              {
                key: "source",
                header: "Source",
                render: (ticket) => ticketSourceLabel(ticket.source),
              },
              {
                key: "state",
                header: "State",
                render: (ticket) => {
                  const verdict = ticket.triage_verdict;
                  const reason =
                    ticket.state === "not_run" && verdict?.reason
                      ? verdict.reason
                      : ticketStateReason(ticket.state);
                  const verdictTag = verdict
                    ? `${verdict.is_bug ? "Bug" : "Non-bug"} · ${verdict.is_actionable ? "Actionable" : "Not actionable"}`
                    : null;
                  return (
                    <div className="flex min-w-0 flex-col gap-1">
                      <Badge variant={ticketStateBadgeVariant(ticket.state)}>
                        {ticketStateLabel(ticket.state)}
                      </Badge>
                      {reason ? (
                        <span className="text-xs text-muted-foreground">
                          {reason}
                        </span>
                      ) : verdictTag ? (
                        <span className="text-xs text-muted-foreground">
                          {verdictTag}
                        </span>
                      ) : null}
                    </div>
                  );
                },
              },
              {
                key: "goal",
                header: "Goal",
                render: (ticket) =>
                  ticket.goal_id ? (
                    <span className="break-all font-mono text-xs text-foreground">
                      {ticket.goal_id}
                    </span>
                  ) : (
                    <Badge variant="outline">Not adopted</Badge>
                  ),
              },
              {
                key: "theme",
                header: "Theme",
                render: (ticket) =>
                  ticket.theme_id ? (
                    <span className="break-all font-mono text-xs text-foreground">
                      {ticket.theme_id}
                    </span>
                  ) : (
                    <span className="text-xs text-muted-foreground">None</span>
                  ),
              },
              {
                key: "plan",
                header: "Plan item",
                render: () => (
                  <span className="text-xs text-muted-foreground">
                    {PLAN_ITEM_EMPTY_LABEL}
                  </span>
                ),
              },
              {
                key: "prs",
                header: "Pull requests",
                render: () => (
                  <span className="text-xs text-muted-foreground">
                    {LINKED_PRS_EMPTY_LABEL}
                  </span>
                ),
              },
              {
                key: "acceptance",
                header: "Acceptance",
                render: () => (
                  <span className="text-xs text-muted-foreground">
                    {ACCEPTANCE_RESULT_EMPTY_LABEL}
                  </span>
                ),
              },
            ]}
          />
        )}
      </Surface>

      <div className="flex justify-end">
        {cursor ? (
          <LoadMoreButton
            disabled={loading}
            aria-busy={loading}
            onClick={loadMore}
            className="hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
          >
            {loading ? "Loading..." : "Load more"}
          </LoadMoreButton>
        ) : !error && tickets.length > 0 ? (
          <p className="text-sm text-muted-foreground">End of list</p>
        ) : null}
      </div>
    </PageContainer>
  );
}
