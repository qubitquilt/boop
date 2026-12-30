"use client";

import { use, useEffect, useState, type ReactNode } from "react";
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
import { tenantActionError } from "@/lib/action-error";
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

/** Bounded number of goal plans inspected for pull requests. */
const PLAN_GOAL_LIMIT = 5;

/** Bounded number of ticket pages inspected for goals and pull requests. */
const TICKET_PAGE_LIMIT = 5;

type Section<T> = {
  data: T;
  error: string | null;
  loaded: boolean;
};

type ThemeSections = {
  theme: Section<Theme | null>;
  entries: Section<KnowledgeEntry[]>;
  tickets: Section<{ tickets: Ticket[]; truncated: boolean }>;
  goals: Section<Goal[]>;
};

const INITIAL_SECTIONS: ThemeSections = {
  theme: { data: null, error: null, loaded: false },
  entries: { data: [], error: null, loaded: false },
  tickets: { data: { tickets: [], truncated: false }, error: null, loaded: false },
  goals: { data: [], error: null, loaded: false },
};

/**
 * Theme detail page (#1065).
 *
 * A theme page opens on its knowledge entries, not on a summary of the
 * theme. The tickets matched to it, the pull requests it produced, and
 * the goal it serves sit on the same page below the entries.
 *
 * Each section loads independently: a failed lookup fails closed with a
 * visible message and never erases the complete sections around it.
 * Nothing on the page is a generated claim: the entries, tickets, PRs,
 * goal, and progress all come from stored records.
 */
export default function ThemeDetailPage(props: {
  params: Promise<{ slug: string; themeId: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const themeId = decodeUrlSegment(params.themeId);

  const [sections, setSections] = useState<ThemeSections>(INITIAL_SECTIONS);
  const [planResult, setPlanResult] = useState<{
    items: PlanItem[];
    notice: string | null;
  }>({ items: [], notice: null });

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

      const themeOutcome = resolveTheme(themesRes, themeId);
      const entries = sectionOf(
        entriesRes,
        [] as KnowledgeEntry[],
        (body) => body.entries ?? [],
        "load knowledge entries",
      );
      const ticketsSection = sectionOf(
        ticketsRes,
        { tickets: [] as Ticket[], truncated: false },
        (value) => value,
        "load theme tickets",
      );
      const goals = sectionOf(
        goalsRes,
        [] as Goal[],
        (body) => body.goals ?? [],
        "load goals",
      );

      setSections({
        theme: {
          data: themeOutcome.theme,
          error: themeOutcome.error,
          loaded: true,
        },
        entries,
        tickets: {
          data: ticketsSection.data,
          error: ticketsSection.error,
          loaded: true,
        },
        goals,
      });

      // Pull requests come only from attributed entries and from plan
      // items under the goals this theme (or its tickets) serves.
      const goalIds = new Set<string>();
      if (themeOutcome.theme?.goal_id) goalIds.add(themeOutcome.theme.goal_id);
      for (const ticket of ticketsSection.data.tickets) {
        if (ticket.goal_id) goalIds.add(ticket.goal_id);
      }
      const notices: string[] = [];
      if (ticketsSection.data.truncated) notices.push(ticketTruncatedNotice());

      const ids = [...goalIds].slice(0, PLAN_GOAL_LIMIT);
      if (ids.length === 0) {
        setPlanResult({
          items: [],
          notice: notices.length > 0 ? notices.join(" ") : null,
        });
        return;
      }

      const planResults = await Promise.allSettled(
        ids.map((goalId) => api.getTenantGoalPlan(slug, goalId)),
      );
      if (!active) return;
      const items: PlanItem[] = [];
      for (const result of planResults) {
        if (result.status !== "fulfilled") {
          notices.push(tenantActionError(result.reason, "load goal plans"));
          continue;
        }
        for (const item of result.value.plan?.items ?? []) {
          if (item.theme_id === themeId) items.push(item);
        }
      }
      if (goalIds.size > PLAN_GOAL_LIMIT) notices.push(planTruncatedNotice());
      setPlanResult({
        items,
        notice: notices.length > 0 ? notices.join(" ") : null,
      });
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
  const theme = sections.theme.data;
  const entries = sections.entries.data;
  const visibleEntries = visibleKnowledgeEntries(entries);
  const prs = collectThemePRs(entries, planResult.items);
  const servedGoal = theme?.goal_id
    ? (sections.goals.data.find((one) => one.id === theme.goal_id) ?? null)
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

      {sections.theme.error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{sections.theme.error}</AlertDescription>
        </Alert>
      ) : null}

      {sections.theme.loaded && theme ? (
        <Surface
          data-testid="theme-header"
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
        data-testid="knowledge-entries-section"
        header={
          <SurfaceHeaderTitle
            title="Knowledge entries"
            subtitle="What Boop learned under this theme, with its provenance."
          />
        }
      >
        <SectionBody
          error={sections.entries.error}
          loaded={sections.entries.loaded}
          empty={visibleEntries.length === 0}
          emptyMessage="No attributed knowledge entries yet. Entries appear here once a learning run records something under this theme with its run provenance."
          skeletonClassName="h-24 w-full"
        >
          <KnowledgeEntryList
            entries={entries}
            themeTitle={theme?.title}
            runHref={runHref}
            ticketHref={ticketHref}
            goalHref={goalHref}
            prHref={(ref) => prRefHref(ref) ?? undefined}
          />
        </SectionBody>
      </Surface>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Surface
          data-testid="theme-tickets-section"
          header={
            <SurfaceHeaderTitle
              title="Tickets"
              subtitle="Tickets matched to this theme"
            />
          }
        >
          <SectionBody
            error={sections.tickets.error}
            loaded={sections.tickets.loaded}
            empty={sections.tickets.data.tickets.length === 0}
            emptyMessage="No tickets matched to this theme yet."
            skeletonClassName="h-16 w-full"
          >
            <div className="flex flex-col gap-2">
              {sections.tickets.data.truncated ? (
                <p className="m-0 text-xs text-muted-foreground">
                  Showing the first {TICKET_PAGE_LIMIT} pages of tickets; older
                  tickets are not listed.
                </p>
              ) : null}
              <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                {sections.tickets.data.tickets.map((ticket) => (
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
          </SectionBody>
        </Surface>

        <Surface
          data-testid="theme-goal-section"
          header={
            <SurfaceHeaderTitle
              title="Goal it serves"
              subtitle="The goal this theme is attached to"
            />
          }
        >
          {sections.goals.error ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{sections.goals.error}</AlertDescription>
            </Alert>
          ) : null}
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
                    {formatCriteriaProgress(0, servedGoal.criteria.length)}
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
        data-testid="theme-prs-section"
        header={
          <SurfaceHeaderTitle
            title="Pull requests"
            subtitle="PRs recorded on this theme's knowledge entries and plan items"
          />
        }
      >
        {planResult.notice ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{planResult.notice}</AlertDescription>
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

/**
 * The one fail-closed render shape for a loaded section: error, loading,
 * empty, or content. A failed lookup is always visible and never erases
 * the sections around it.
 */
function SectionBody({
  error,
  loaded,
  empty,
  emptyMessage,
  skeletonClassName,
  children,
}: {
  error: string | null;
  loaded: boolean;
  empty: boolean;
  emptyMessage: string;
  skeletonClassName: string;
  children: ReactNode;
}) {
  if (error) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  }
  if (!loaded) return <Skeleton className={skeletonClassName} />;
  if (empty) {
    return <p className="m-0 text-sm text-muted-foreground">{emptyMessage}</p>;
  }
  return <>{children}</>;
}

/** A settled request becomes a section with its own error or data. */
function sectionOf<R, T>(
  result: PromiseSettledResult<R>,
  empty: T,
  read: (value: R) => T,
  action: string,
): Section<T> {
  if (result.status === "fulfilled") {
    return { data: read(result.value), error: null, loaded: true };
  }
  return {
    data: empty,
    error: tenantActionError(result.reason, action),
    loaded: true,
  };
}

/** Distinguish a failed themes lookup from an unknown theme id. */
function resolveTheme(
  result: PromiseSettledResult<{ themes: Theme[] }>,
  themeId: string,
): { theme: Theme | null; error: string | null } {
  if (result.status === "rejected") {
    return { theme: null, error: tenantActionError(result.reason, "load theme") };
  }
  const theme = result.value.themes.find((one) => one.id === themeId) ?? null;
  if (!theme) {
    return { theme: null, error: "This theme is not in this workspace." };
  }
  return { theme, error: null };
}

function planTruncatedNotice(): string {
  return `Only the first ${PLAN_GOAL_LIMIT} goal plans were checked, so pull requests from other goals may be missing.`;
}

function ticketTruncatedNotice(): string {
  return `Only the first ${TICKET_PAGE_LIMIT} pages of tickets were checked, so some goals may be missing and their pull requests may not appear.`;
}

/** Tickets with this theme, following the cursor while there are more pages. */
async function loadThemeTickets(
  api: ReturnType<typeof tenantApi>,
  slug: string,
  themeId: string,
): Promise<{ tickets: Ticket[]; truncated: boolean }> {
  const matched: Ticket[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < TICKET_PAGE_LIMIT; page++) {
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
