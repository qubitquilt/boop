"use client";

import { useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  EmptyState,
  FormField,
  GuideCallout,
  Input,
  LoadMoreButton,
  PageContainer,
  PageHeader,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
  TextArea,
} from "@boop/ui";
import type {
  Goal,
  TenantRepo,
  Theme,
  Ticket,
  TicketState,
} from "@boop/api-client/tenant";
import { tenantApi } from "@/lib/client-api";
import { tenantActionError } from "@/lib/action-error";
import {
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
  goals = [],
  themes = [],
  repos = [],
  goalsUnavailable = false,
  themesUnavailable = false,
  reposUnavailable = false,
}: {
  slug: string;
  initialTickets: Ticket[];
  initialCursor: string | null;
  initialError: string | null;
  goals?: Goal[];
  themes?: Theme[];
  repos?: TenantRepo[];
  goalsUnavailable?: boolean;
  themesUnavailable?: boolean;
  reposUnavailable?: boolean;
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

  const [sheetOpen, setSheetOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newRepo, setNewRepo] = useState("__none__");
  const [newGoalId, setNewGoalId] = useState("__none__");
  const [newThemeId, setNewThemeId] = useState("__none__");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createSuccess, setCreateSuccess] = useState<string | null>(null);

  const goalById = useMemo(() => new Map(goals.map((g) => [g.id, g])), [goals]);
  const themeById = useMemo(() => new Map(themes.map((t) => [t.id, t])), [themes]);

  const hasFilters = query.adoption !== "all" || Boolean(query.state);
  const baseHref = `/t/${encodeURIComponent(slug)}/tickets`;
  const goalsHref = `/t/${encodeURIComponent(slug)}/goals`;
  const knowledgeHref = `/t/${encodeURIComponent(slug)}/knowledge`;

  async function handleCreateTicket(e: FormEvent) {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title) {
      setCreateError("Title is required.");
      return;
    }
    setCreateBusy(true);
    setCreateError(null);
    const [owner, repo] = newRepo !== "__none__" ? newRepo.split("/") : ["", ""];
    const goalId = newGoalId !== "__none__" ? newGoalId : undefined;
    try {
      const created = await tenantApi().createTenantTicket(slug, {
        title,
        body: newBody.trim() || undefined,
        owner: owner || undefined,
        repo: repo || undefined,
        goal_id: goalId,
        theme_id: goalId && newThemeId !== "__none__" ? newThemeId : undefined,
      });
      setNewTitle("");
      setNewBody("");
      setNewRepo("__none__");
      setNewGoalId("__none__");
      setNewThemeId("__none__");
      setSheetOpen(false);
      setCreateSuccess(`Ticket "${created.title}" created.`);
      reload();
    } catch (err) {
      setCreateError(tenantActionError(err, "create ticket"));
    } finally {
      setCreateBusy(false);
    }
  }

  return (
    <PageContainer gap="gap-4">
      <PageHeader
        title="Tickets"
        subtitle="Work items from GitHub issues or authored directly in Boop."
        actions={
          <Button variant="primary" onClick={() => setSheetOpen(true)}>
            New ticket
          </Button>
        }
      />

      <GuideCallout
        id="tickets-guide"
        title="How tickets connect to goals and plans"
        badge={{ label: "Intake & Planning", tone: "preview" }}
        description="GitHub issues arrive automatically via webhook, or you can author tickets directly here. Link each ticket to a Goal so Boop can include it when generating a plan."
        steps={[
          { label: "Capture work", detail: "GitHub issues arrive automatically, or click New ticket." },
          { label: "Link to a Goal", detail: "Open a ticket and attach it to a Goal & Theme.", href: goalsHref },
          { label: "Generate a Plan", detail: "Open the Goal's Plan tab to kick off planning." },
        ]}
      />

      {createSuccess ? (
        <Alert role="status">
          <AlertDescription>{createSuccess}</AlertDescription>
        </Alert>
      ) : null}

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
            title="All tickets"
            subtitle={
              loading && tickets.length === 0
                ? "Loading…"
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
            <SelectTrigger aria-label="Filter by adoption" className="w-full sm:w-[180px]">
              <SelectValue placeholder="All tickets" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="all">All</SelectItem>
                <SelectItem value="not_adopted">Not linked to a goal</SelectItem>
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
            <SelectTrigger aria-label="Filter by state" className="w-full sm:w-[180px]">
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
            title={hasFilters ? "No tickets match these filters." : "No tickets yet."}
            description={
              hasFilters
                ? "Clear the filters to see every ticket in this workspace."
                : "Author a ticket here or open a GitHub issue in a connected repository."
            }
            action={
              hasFilters ? (
                <Button variant="ghost" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : (
                <Button variant="primary" onClick={() => setSheetOpen(true)}>
                  New ticket
                </Button>
              )
            }
          />
        ) : (
          <FeedList
            rows={tickets}
            rowKey={(ticket) => ticket.id}
            titleKey="title"
            tableClassName="min-w-[720px]"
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
                            ? "block max-w-[380px] truncate font-medium text-foreground hover:text-primary hover:underline"
                            : "block min-w-0 break-words font-medium text-foreground hover:text-primary hover:underline"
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
                  return (
                    <div className="flex min-w-0 flex-col gap-1">
                      <Badge variant={ticketStateBadgeVariant(ticket.state)}>
                        {ticketStateLabel(ticket.state)}
                      </Badge>
                      {reason ? (
                        <span className="text-xs text-muted-foreground">
                          {reason}
                        </span>
                      ) : null}
                    </div>
                  );
                },
              },
              {
                key: "goal",
                header: "Goal",
                render: (ticket) => {
                  if (!ticket.goal_id) {
                    return <Badge variant="outline">Not linked</Badge>;
                  }
                  const goal = goalById.get(ticket.goal_id);
                  return (
                    <Link
                      href={`${goalsHref}/${encodeURIComponent(ticket.goal_id)}`}
                      className="text-sm font-medium text-link hover:underline"
                    >
                      {goal ? goal.title : "View goal"}
                    </Link>
                  );
                },
              },
              {
                key: "theme",
                header: "Theme",
                render: (ticket) => {
                  if (!ticket.theme_id) {
                    return <span className="text-xs text-muted-foreground">None</span>;
                  }
                  const theme = themeById.get(ticket.theme_id);
                  return (
                    <Link
                      href={`${knowledgeHref}?tab=themes`}
                      className="text-sm text-link hover:underline"
                    >
                      {theme ? theme.title : "View theme"}
                    </Link>
                  );
                },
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
            {loading ? "Loading…" : "Load more"}
          </LoadMoreButton>
        ) : !error && tickets.length > 0 ? (
          <p className="text-sm text-muted-foreground">End of list</p>
        ) : null}
      </div>

      <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
        <SheetContent side="right" className="flex max-w-lg flex-col gap-4 overflow-y-auto">
          <SheetHeader>
            <SheetTitle>New ticket</SheetTitle>
            <SheetDescription>
              Author a work item directly in Boop and optionally link it to a
              goal and product theme.
            </SheetDescription>
          </SheetHeader>
          <form className="flex flex-col gap-4" onSubmit={(e) => void handleCreateTicket(e)}>
            {createError ? (
              <Alert variant="destructive">
                <AlertDescription>{createError}</AlertDescription>
              </Alert>
            ) : null}
            {goalsUnavailable || themesUnavailable || reposUnavailable ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>
                  Could not load{" "}
                  {[
                    ...(goalsUnavailable ? ["goals"] : []),
                    ...(themesUnavailable ? ["themes"] : []),
                    ...(reposUnavailable ? ["repositories"] : []),
                  ].join(", ")}
                  . Those pickers are temporarily unavailable; you can still create
                  a ticket without linking them.
                </AlertDescription>
              </Alert>
            ) : null}
            <FormField id="new-ticket-title" label="Title">
              <Input
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Validate SSO state token on callback"
                disabled={createBusy}
                required
              />
            </FormField>
            <FormField id="new-ticket-body" label="Description (optional)">
              <TextArea
                value={newBody}
                onChange={(e) => setNewBody(e.target.value)}
                placeholder="Acceptance details, reproduction steps, or scope…"
                rows={5}
                disabled={createBusy}
              />
            </FormField>
            {reposUnavailable || repos.length > 0 ? (
              <FormField id="new-ticket-repo" label="Repository (optional)">
                <Select
                  value={newRepo}
                  onValueChange={setNewRepo}
                  disabled={createBusy || reposUnavailable}
                >
                  <SelectTrigger id="new-ticket-repo">
                    <SelectValue
                      placeholder={reposUnavailable ? "Repositories unavailable" : "None"}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="__none__">
                        {reposUnavailable ? "Repositories unavailable" : "None"}
                      </SelectItem>
                      {repos.map((r) => {
                        const key = `${r.owner}/${r.name}`;
                        return (
                          <SelectItem key={key} value={key}>
                            {key}
                          </SelectItem>
                        );
                      })}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </FormField>
            ) : null}
            <FormField id="new-ticket-goal" label="Link to goal (optional)">
              <Select
                value={newGoalId}
                onValueChange={(value) => {
                  setNewGoalId(value);
                  if (value === "__none__") setNewThemeId("__none__");
                }}
                disabled={createBusy || goalsUnavailable}
              >
                <SelectTrigger id="new-ticket-goal">
                  <SelectValue
                    placeholder={goalsUnavailable ? "Goals unavailable" : "No goal yet"}
                  />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="__none__">
                      {goalsUnavailable ? "Goals unavailable" : "No goal yet"}
                    </SelectItem>
                    {goals.map((g) => (
                      <SelectItem key={g.id} value={g.id}>
                        {g.title}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </FormField>
            <FormField id="new-ticket-theme" label="Product theme (optional)">
              <Select
                value={newThemeId}
                onValueChange={setNewThemeId}
                disabled={createBusy || themesUnavailable || newGoalId === "__none__"}
              >
                <SelectTrigger id="new-ticket-theme">
                  <SelectValue
                    placeholder={
                      themesUnavailable
                        ? "Themes unavailable"
                        : newGoalId === "__none__"
                          ? "Select a goal first"
                          : "No theme"
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="__none__">
                      {themesUnavailable
                        ? "Themes unavailable"
                        : newGoalId === "__none__"
                          ? "Select a goal first"
                          : "No theme"}
                    </SelectItem>
                    {themes
                      .filter((t) => t.state !== "archived")
                      .map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {t.title}
                        </SelectItem>
                      ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </FormField>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="secondary" disabled={createBusy} onClick={() => setSheetOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={createBusy}>
                {createBusy ? "Creating…" : "Create ticket"}
              </Button>
            </div>
          </form>
        </SheetContent>
      </Sheet>
    </PageContainer>
  );
}
