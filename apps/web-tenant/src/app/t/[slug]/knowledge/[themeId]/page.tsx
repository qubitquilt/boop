"use client";

import { use, useEffect, useState } from "react";
import Link from "next/link";
import {
  Alert,
  AlertDescription,
  Badge,
  KnowledgeEntryList,
  PageContainer,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
  formatThemeChangedAt,
  formatThemeEntryCount,
  visibleKnowledgeEntries,
} from "@boop/ui";
import type {
  Goal,
  KnowledgeEntry,
  PlanItem,
  Theme,
  Ticket,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { tenantApi } from "@/lib/client-api";
import {
  GOAL_STATE_LABELS,
  formatCriteriaProgress,
  goalStateBadgeVariant,
} from "@/lib/goals";
import {
  ticketCoordinate,
  ticketDisplayTitle,
  ticketStateBadgeVariant,
  ticketStateLabel,
} from "@/lib/tickets";
import { collectThemePRs, prRefHref } from "./_theme-prs";

/**
 * Theme detail page (#1065).
 *
 * A theme page opens on its knowledge entries, not on a summary of the
 * theme. The tickets matched to it, the pull requests it produced, and
 * the goal it serves sit on the same page below the entries.
 *
 * Each section loads independently: a failed lookup fails closed with a
 * visible message and never erases the complete sections around it.
 * Nothing on the page is a generated claim — the entries, tickets, PRs,
 * goal, and progress all come from stored records.
 */
export default function ThemeDetailPage(props: {
  params: Promise<{ slug: string; themeId: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const themeId = decodeUrlSegment(params.themeId);

  const [theme, setTheme] = useState<Theme | null>(null);
  const [themeError, setThemeError] = useState<string | null>(null);
  const [themeLoaded, setThemeLoaded] = useState(false);
  const [entries, setEntries] = useState<KnowledgeEntry[]>([]);
  const [entriesError, setEntriesError] = useState<string | null>(null);
  const [entriesLoaded, setEntriesLoaded] = useState(false);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [ticketsTruncated, setTicketsTruncated] = useState(false);
  const [ticketsError, setTicketsError] = useState<string | null>(null);
  const [ticketsLoaded, setTicketsLoaded] = useState(false);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [planItems, setPlanItems] = useState<PlanItem[]>([]);
  const [prsError, setPrsError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      const api = tenantApi();
      const [themesRes, entriesRes, ticketsRes, goalsRes] =
        await Promise.allSettled([
          api.listTenantThemes(slug),
          api.listTenantThemeKnowledge(slug, themeId),
          loadThemeTickets(api, slug, themeId),
          api.listTenantGoals(slug),
        ]);
      if (!active) return;

      const resolvedTheme =
        themesRes.status === "fulfilled"
          ? (themesRes.value.themes.find((one) => one.id === themeId) ?? null)
          : null;
      setTheme(resolvedTheme);
      setThemeError(
        themesRes.status === "rejected"
          ? "We could not load this theme."
          : resolvedTheme === null
            ? "This theme is not in this workspace."
            : null,
      );
      setThemeLoaded(true);

      setEntries(entriesRes.status === "fulfilled" ? (entriesRes.value.entries ?? []) : []);
      setEntriesError(
        entriesRes.status === "rejected"
          ? "We could not load this theme's knowledge entries."
          : null,
      );
      setEntriesLoaded(true);

      const themeTickets = ticketsRes.status === "fulfilled" ? ticketsRes.value.tickets : [];
      setTickets(themeTickets);
      setTicketsTruncated(
        ticketsRes.status === "fulfilled" ? ticketsRes.value.truncated : false,
      );
      setTicketsError(
        ticketsRes.status === "rejected"
          ? "We could not load this theme's tickets."
          : null,
      );
      setTicketsLoaded(true);

      const goalsList = goalsRes.status === "fulfilled" ? (goalsRes.value.goals ?? []) : [];
      setGoals(goalsList);

      // Pull requests come only from attributed entries and from plan
      // items under the goals this theme (or its tickets) serves.
      const goalIds = new Set<string>();
      if (resolvedTheme?.goal_id) goalIds.add(resolvedTheme.goal_id);
      for (const ticket of themeTickets) {
        if (ticket.goal_id) goalIds.add(ticket.goal_id);
      }
      const ids = [...goalIds].slice(0, 5);
      if (ids.length === 0) return;

      const planResults = await Promise.allSettled(
        ids.map((goalId) => api.getTenantGoalPlan(slug, goalId)),
      );
      if (!active) return;
      const items: PlanItem[] = [];
      let planFailed = false;
      for (const result of planResults) {
        if (result.status !== "fulfilled") {
          planFailed = true;
          continue;
        }
        for (const item of result.value.plan?.items ?? []) {
          if (item.theme_id === themeId) items.push(item);
        }
      }
      setPlanItems(items);
      if (planFailed) {
        setPrsError(
          "Some goal plans could not be loaded, so their pull requests may be missing.",
        );
      }
    })();
    return () => {
      active = false;
    };
  }, [slug, themeId]);

  const knowledgeHref = `/t/${encodeURIComponent(slug)}/knowledge?tab=themes`;
  const runHref = (runId: string) =>
    `/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runId)}`;
  const ticketHref = (ticketId: string) =>
    `/t/${encodeURIComponent(slug)}/tickets/${encodeURIComponent(ticketId)}`;
  const goalHref = (goalId: string) =>
    `/t/${encodeURIComponent(slug)}/goals/${encodeURIComponent(goalId)}`;
  const visibleEntries = visibleKnowledgeEntries(entries);
  const prs = collectThemePRs(entries, planItems);
  const servedGoal = theme?.goal_id
    ? (goals.find((one) => one.id === theme.goal_id) ?? null)
    : null;

  return (
    <PageContainer gap="gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          href={knowledgeHref}
          className="inline-flex min-h-7 items-center text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
        >
          Back to Knowledge
        </Link>
      </div>

      {themeError ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{themeError}</AlertDescription>
        </Alert>
      ) : null}

      {!themeLoaded ? (
        <Skeleton className="h-24 w-full" />
      ) : theme ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title={theme.title}
              subtitle={theme.description || undefined}
            />
          }
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <Badge variant="outline">{theme.state}</Badge>
            <span>{formatThemeEntryCount(theme.entry_count)}</span>
            <span>changed {formatThemeChangedAt(theme.updated_at)}</span>
          </div>
        </Surface>
      ) : null}

      {/* The entries lead: a theme page opens on what Boop learned. */}
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Knowledge entries"
            subtitle="What Boop learned under this theme, with its provenance."
          />
        }
      >
        {entriesError ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{entriesError}</AlertDescription>
          </Alert>
        ) : !entriesLoaded ? (
          <Skeleton className="h-24 w-full" />
        ) : visibleEntries.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">
            No attributed knowledge entries yet. Entries appear here once a
            learning run records something under this theme with its run
            provenance.
          </p>
        ) : (
          <KnowledgeEntryList
            entries={entries}
            themeTitle={theme?.title}
            runHref={runHref}
            ticketHref={ticketHref}
            goalHref={goalHref}
            prHref={(ref) => prRefHref(ref) ?? undefined}
          />
        )}
      </Surface>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Tickets"
              subtitle="Tickets matched to this theme"
            />
          }
        >
          {ticketsError ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{ticketsError}</AlertDescription>
            </Alert>
          ) : !ticketsLoaded ? (
            <Skeleton className="h-16 w-full" />
          ) : tickets.length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">
              No tickets matched to this theme yet.
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {ticketsTruncated ? (
                <p className="m-0 text-xs text-muted-foreground">
                  Showing the first page of tickets; older tickets are not listed.
                </p>
              ) : null}
              <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                {tickets.map((ticket) => (
                  <li
                    key={ticket.id}
                    data-testid="theme-ticket"
                    className="flex min-w-0 flex-col gap-1 py-2.5 first:pt-0 last:pb-0"
                  >
                    <Link
                      href={ticketHref(ticket.id)}
                      className="break-words text-sm font-medium text-foreground hover:text-primary hover:underline"
                    >
                      {ticketDisplayTitle(ticket)}
                    </Link>
                    <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span className="break-all font-mono">
                        {ticketCoordinate(ticket)}
                      </span>
                      <Badge variant={ticketStateBadgeVariant(ticket.state)}>
                        {ticketStateLabel(ticket.state)}
                      </Badge>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Surface>

        <Surface
          header={
            <SurfaceHeaderTitle
              title="Goal it serves"
              subtitle="The goal this theme is attached to"
            />
          }
        >
          {theme?.goal_id ? (
            servedGoal ? (
              <div className="flex min-w-0 flex-col gap-2">
                <Link
                  href={goalHref(servedGoal.id)}
                  className="break-words text-sm font-medium text-foreground hover:text-primary hover:underline"
                >
                  {servedGoal.title}
                </Link>
                <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant={goalStateBadgeVariant(servedGoal.state)}>
                    {GOAL_STATE_LABELS[servedGoal.state]}
                  </Badge>
                  <span className="font-mono">
                    {formatCriteriaProgress(
                      servedGoal.state === "met" ? servedGoal.criteria.length : 0,
                      servedGoal.criteria.length,
                    )}
                  </span>
                </div>
              </div>
            ) : (
              <Link
                href={goalHref(theme.goal_id)}
                className="break-all font-mono text-sm text-link hover:underline"
              >
                {theme.goal_id}
              </Link>
            )
          ) : (
            <p className="m-0 text-sm text-muted-foreground">
              No goal attached to this theme yet.
            </p>
          )}
        </Surface>
      </div>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Pull requests"
            subtitle="PRs recorded on this theme's knowledge entries and plan items"
          />
        }
      >
        {prsError ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{prsError}</AlertDescription>
          </Alert>
        ) : null}
        {prs.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">
            No pull requests linked to this theme yet.
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
            {prs.map((pr) => (
              <li
                key={pr.key}
                data-testid="theme-pr"
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2.5 text-sm first:pt-0 last:pb-0"
              >
                <span className="min-w-0 break-all font-mono text-xs text-foreground">
                  {pr.label}
                </span>
                {pr.href ? (
                  <a
                    href={pr.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-medium text-link hover:underline"
                  >
                    Open PR ↗
                  </a>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Surface>
    </PageContainer>
  );
}

/** Tickets with this theme, following the cursor while there are more pages. */
async function loadThemeTickets(
  api: ReturnType<typeof tenantApi>,
  slug: string,
  themeId: string,
): Promise<{ tickets: Ticket[]; truncated: boolean }> {
  const matched: Ticket[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const res = await api.listTenantTickets(slug, {
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    for (const ticket of res.tickets ?? []) {
      if (ticket.theme_id === themeId) matched.push(ticket);
    }
    cursor = res.next_cursor || undefined;
    if (!cursor) return { tickets: matched, truncated: false };
  }
  return { tickets: matched, truncated: Boolean(cursor) };
}
