import type { ComponentType, SVGProps } from "react";
import {
  CheckIcon,
  CircleDotIcon,
  CircleIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  MinusIcon,
  TicketIcon,
  XIcon,
} from "lucide-react";

import type { components } from "@boop/api-client";

import { Badge } from "../components/ui/badge";
import { cn } from "../lib/utils";

/**
 * The durable plan board (BOOP-554 / #1064).
 *
 * Renders the foreman's durable plan stored in the receiver: confirmed
 * themes as groups, plan items as rows carrying their ticket, branch,
 * pull request, verbatim scope and definition of done, and per-item
 * execution state.
 *
 * Every plan item row carries `data-boop-touch=""` so coarse pointers
 * grow the row to the 40px touch target floor without altering desktop
 * density.
 */

export type PlanBoardStatus = components["schemas"]["PlanStatus"];
export type PlanBoardItemState = components["schemas"]["PlanItemState"];
export type PlanBoardProposedTheme = components["schemas"]["PlanProposedTheme"];
export type PlanBoardItem = components["schemas"]["PlanItem"];
export type PlanBoardThemeGroup = components["schemas"]["PlanThemeGroup"];
export type PlanBoardPlan = components["schemas"]["Plan"];

export const PLAN_STATUS_LABELS: Readonly<Record<PlanBoardStatus, string>> =
  Object.freeze({
    ready: "Ready",
    approved: "Approved",
    in_flight: "In flight",
    completed: "Completed",
    superseded: "Superseded",
    halted: "Halted",
  });

export const PLAN_ITEM_STATE_LABELS: Readonly<Record<PlanBoardItemState, string>> =
  Object.freeze({
    planned: "Planned",
    in_flight: "In flight",
    in_review: "In review",
    done: "Done",
    blocked: "Blocked",
  });

function fallbackLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "Unknown";
  return trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

/** Human-readable label for a plan's top-level status. */
export function planStatusLabel(status: PlanBoardStatus | string): string {
  const known = PLAN_STATUS_LABELS[status as PlanBoardStatus];
  return known ?? fallbackLabel(status);
}

/** Human-readable label for one plan item's execution state. */
export function planItemStateLabel(state: PlanBoardItemState | string): string {
  const known = PLAN_ITEM_STATE_LABELS[state as PlanBoardItemState];
  return known ?? fallbackLabel(state);
}

/**
 * True when the plan itself is marked `in_flight` or when any item in
 * the plan is currently executing (`in_flight`).
 */
export function isPlanInFlight(
  plan: Pick<PlanBoardPlan, "status" | "items" | "theme_groups">,
): boolean {
  if (plan.status === "in_flight") return true;
  if (plan.items.some((item) => item.state === "in_flight")) return true;
  return plan.theme_groups.some((group) =>
    group.items.some((item) => item.state === "in_flight"),
  );
}

/** Accept only explicit http(s) URLs for external links (PRs, branches). */
function safeHttpUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

/**
 * Accept either a root-relative app path (`/t/...`, rejecting protocol-
 * relative `//...`) or an explicit http(s) URL. Rejects `javascript:`,
 * `data:`, and malformed hrefs.
 */
function safeHref(raw?: string | null): { href: string; external: boolean } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return { href: trimmed, external: false };
  }
  const externalUrl = safeHttpUrl(trimmed);
  if (externalUrl) {
    return { href: externalUrl, external: true };
  }
  return null;
}

/**
 * Format an ISO timestamp in UTC so SSR and client hydration agree.
 */
function formatPlanUtcTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return `${parsed.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function formatItemCount(count: number): string {
  return count === 1 ? "1 item" : `${count} items`;
}

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

type BadgeStyle = {
  icon: Icon;
  fg: string;
  border: string;
  pulse?: boolean;
};

const PLAN_STATUS_STYLES: Record<PlanBoardStatus, BadgeStyle> = {
  ready: {
    icon: CircleIcon,
    fg: "text-status-pending-fg",
    border: "border-border",
  },
  in_flight: {
    icon: CircleDotIcon,
    fg: "text-status-running-fg",
    border: "border-status-running-fg/40",
    pulse: true,
  },
  completed: {
    icon: CheckIcon,
    fg: "text-status-succeeded-fg",
    border: "border-tier-optional-border",
  },
  superseded: {
    icon: MinusIcon,
    fg: "text-status-canceled-fg",
    border: "border-border",
  },
  approved: {
    icon: CheckIcon,
    fg: "text-status-succeeded-fg",
    border: "border-tier-optional-border",
  },
  halted: {
    icon: CircleIcon,
    fg: "text-destructive",
    border: "border-destructive/40",
  },
};

const ITEM_STATE_STYLES: Record<PlanBoardItemState, BadgeStyle> = {
  planned: {
    icon: CircleIcon,
    fg: "text-status-pending-fg",
    border: "border-border",
  },
  in_flight: {
    icon: CircleDotIcon,
    fg: "text-status-running-fg",
    border: "border-status-running-fg/40",
    pulse: true,
  },
  in_review: {
    icon: GitPullRequestIcon,
    fg: "text-status-parked-fg",
    border: "border-status-parked-fg/40",
  },
  done: {
    icon: CheckIcon,
    fg: "text-status-succeeded-fg",
    border: "border-tier-optional-border",
  },
  blocked: {
    icon: XIcon,
    fg: "text-status-failed-fg",
    border: "border-tier-blocking-border",
  },
};

/**
 * Resolve confirmed theme groups from the plan. When `theme_groups` is
 * empty but flat `items` are present, group the items by `theme_id` in
 * insertion order so no durable item is ever hidden.
 */
function resolveThemeGroups(plan: PlanBoardPlan): PlanBoardThemeGroup[] {
  if (plan.theme_groups.length > 0) {
    return plan.theme_groups;
  }
  if (plan.items.length === 0) {
    return [];
  }
  const byTheme = new Map<string, PlanBoardThemeGroup>();
  for (const item of plan.items) {
    const key = item.theme_id || "unassigned";
    const existing = byTheme.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      byTheme.set(key, {
        theme_id: item.theme_id,
        title: item.theme_id || "Unassigned theme",
        description: "",
        items: [item],
      });
    }
  }
  return [...byTheme.values()];
}

function countInFlightItems(groups: PlanBoardThemeGroup[], flatItems: PlanBoardItem[]): number {
  const seen = new Set<string>();
  let count = 0;
  for (const group of groups) {
    for (const item of group.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (item.state === "in_flight") count += 1;
    }
  }
  for (const item of flatItems) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.state === "in_flight") count += 1;
  }
  return count;
}

export type PlanBoardProps = {
  plan: PlanBoardPlan;
  /** Optional builder for internal ticket links (e.g. `/t/${slug}/tickets/${ticketId}`). */
  ticketHref?: (ticketId: string) => string | undefined;
  /** Optional human label for a ticket ID (e.g. `LIN-19`). Defaults to `ticketId`. */
  ticketLabel?: (ticketId: string) => string | undefined;
  /** Optional builder for branch links (e.g. GitHub tree URL). */
  branchHref?: (item: PlanBoardItem) => string | undefined;
  /** Optional builder/override for pull request links. Falls back to validated `item.pr_url`. */
  prHref?: (item: PlanBoardItem) => string | undefined;
  /** Optional builder for the source planning or foreman run link. */
  runHref?: (runId: string) => string | undefined;
  /** Optional link to the Knowledge / Themes page for confirming proposed themes. */
  themesHref?: string;
  className?: string;
};

export function PlanBoard({
  plan,
  ticketHref,
  ticketLabel,
  branchHref,
  prHref,
  runHref,
  themesHref,
  className,
}: PlanBoardProps) {
  const groups = resolveThemeGroups(plan);
  const inFlight = isPlanInFlight(plan);
  const inFlightCount = countInFlightItems(groups, plan.items);

  const statusStyle =
    PLAN_STATUS_STYLES[plan.status] ?? PLAN_STATUS_STYLES.ready;
  const StatusIcon = statusStyle.icon;

  const resolvedRunHref = plan.run_id ? safeHref(runHref?.(plan.run_id)) : null;
  const resolvedThemesHref = safeHref(themesHref);
  const shortSha = plan.input_repo_sha ? plan.input_repo_sha.slice(0, 7) : "";
  const shortTicketDigest = plan.input_ticket_digest
    ? plan.input_ticket_digest.slice(0, 12)
    : "";
  const updatedLabel = formatPlanUtcTimestamp(plan.updated_at);
  const createdLabel = formatPlanUtcTimestamp(plan.created_at);

  return (
    <div
      data-testid="plan-board"
      data-plan-id={plan.id}
      data-plan-status={plan.status}
      data-in-flight={inFlight ? "true" : "false"}
      className={cn("flex min-w-0 flex-col gap-4", className)}
    >
      <section
        aria-label="Plan summary"
        className="flex min-w-0 flex-col gap-3 rounded-sm border border-border bg-card p-4"
      >
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 basis-[220px]">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="m-0 text-sm font-medium text-foreground">
                Foreman plan
              </h2>
              <Badge
                variant="outline"
                data-testid="plan-board-status"
                data-status={plan.status}
                className={cn(
                  "gap-1.5 rounded-sm bg-transparent px-1.5 py-0 font-medium",
                  statusStyle.fg,
                  statusStyle.border,
                )}
              >
                <StatusIcon
                  aria-hidden
                  className={cn(
                    "size-3 shrink-0",
                    statusStyle.pulse && "animate-[boop-pulse_1.2s_infinite]",
                  )}
                />
                <span>{planStatusLabel(plan.status)}</span>
              </Badge>
            </div>
            <p className="mt-1 mb-0 text-xs text-muted-foreground">
              Durable plan recorded in the receiver from the foreman&apos;s decision.
            </p>
          </div>
        </div>

        {inFlight ? (
          <div
            role="status"
            data-testid="plan-board-in-flight"
            className="flex min-w-0 items-center gap-2 rounded-sm border border-status-running-fg/40 bg-status-running-bg px-3 py-2 text-xs font-medium text-status-running-fg"
          >
            <CircleDotIcon
              aria-hidden
              className="size-3.5 shrink-0 animate-[boop-pulse_1.2s_infinite]"
            />
            <span>
              {inFlightCount > 0
                ? `Work in flight: ${formatItemCount(inFlightCount)} currently running.`
                : "Work in flight on this plan."}
            </span>
          </div>
        ) : null}

        <dl className="m-0 flex min-w-0 flex-wrap gap-x-5 gap-y-2 border-t border-border-soft pt-3 text-xs">
          {plan.run_id ? (
            <div className="flex min-w-0 items-baseline gap-1.5">
              <dt className="text-muted-foreground">Source run:</dt>
              <dd className="m-0 min-w-0">
                {resolvedRunHref ? (
                  <a
                    href={resolvedRunHref.href}
                    target={resolvedRunHref.external ? "_blank" : undefined}
                    rel={resolvedRunHref.external ? "noopener noreferrer" : undefined}
                    data-testid="plan-board-source-run"
                    data-boop-break=""
                    className="font-mono text-link hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                  >
                    {plan.run_id}
                  </a>
                ) : (
                  <code
                    data-testid="plan-board-source-run"
                    data-boop-break=""
                    className="font-mono text-foreground"
                  >
                    {plan.run_id}
                  </code>
                )}
              </dd>
            </div>
          ) : null}

          {plan.input_repo_ref || shortSha ? (
            <div className="flex min-w-0 items-baseline gap-1.5">
              <dt className="text-muted-foreground">Frozen input:</dt>
              <dd className="m-0 min-w-0">
                <code data-boop-break="" className="font-mono text-foreground">
                  {[plan.input_repo_ref, shortSha].filter(Boolean).join("@")}
                </code>
              </dd>
            </div>
          ) : null}

          {shortTicketDigest ? (
            <div className="flex min-w-0 items-baseline gap-1.5">
              <dt className="text-muted-foreground">Ticket digest:</dt>
              <dd className="m-0 min-w-0">
                <code data-boop-break="" className="font-mono text-foreground">
                  {shortTicketDigest}
                </code>
              </dd>
            </div>
          ) : null}

          {updatedLabel ? (
            <div className="flex min-w-0 items-baseline gap-1.5">
              <dt className="text-muted-foreground">Updated:</dt>
              <dd className="m-0 font-mono text-foreground">{updatedLabel}</dd>
            </div>
          ) : createdLabel ? (
            <div className="flex min-w-0 items-baseline gap-1.5">
              <dt className="text-muted-foreground">Recorded:</dt>
              <dd className="m-0 font-mono text-foreground">{createdLabel}</dd>
            </div>
          ) : null}
        </dl>
      </section>

      {groups.length === 0 ? (
        <section
          data-testid="plan-board-empty-items"
          className="rounded-sm border border-border bg-card p-4 text-sm text-muted-foreground"
        >
          No confirmed plan items yet.
        </section>
      ) : (
        <div className="flex min-w-0 flex-col gap-4">
          {groups.map((group, groupIndex) => {
            const headingId = `plan-${plan.id}-group-${group.theme_id || groupIndex}`;
            const sortedItems = [...group.items].sort(
              (a, b) => a.position - b.position,
            );
            return (
              <section
                key={group.theme_id || `group-${groupIndex}`}
                data-testid="plan-board-group"
                data-theme-id={group.theme_id}
                aria-labelledby={headingId}
                className="flex min-w-0 flex-col rounded-sm border border-border bg-card"
              >
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 border-b border-border px-4 py-3">
                  <div className="min-w-0 flex-1 basis-[200px]">
                    <h3
                      id={headingId}
                      className="m-0 break-words text-sm font-medium text-foreground"
                    >
                      {group.title}
                    </h3>
                    {group.description ? (
                      <p className="mt-0.5 mb-0 break-words text-xs text-muted-foreground">
                        {group.description}
                      </p>
                    ) : null}
                  </div>
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">
                    {formatItemCount(sortedItems.length)}
                  </span>
                </div>

                {sortedItems.length === 0 ? (
                  <p className="m-0 px-4 py-3 text-xs text-muted-foreground">
                    No items in this theme group.
                  </p>
                ) : (
                  <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
                    {sortedItems.map((item) => (
                      <PlanItemRow
                        key={item.id}
                        item={item}
                        ticketHref={ticketHref}
                        ticketLabel={ticketLabel}
                        branchHref={branchHref}
                        prHref={prHref}
                      />
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}

      {plan.proposed_themes.length > 0 ? (
        <section
          data-testid="plan-board-proposed-themes"
          aria-labelledby={`plan-${plan.id}-proposed-themes-heading`}
          className="flex min-w-0 flex-col gap-3 rounded-sm border border-border bg-card p-4"
        >
          <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
            <div className="min-w-0 flex-1 basis-[220px]">
              <h3
                id={`plan-${plan.id}-proposed-themes-heading`}
                className="m-0 text-sm font-medium text-foreground"
              >
                Themes waiting for confirmation
              </h3>
              <p className="mt-0.5 mb-0 text-xs text-muted-foreground">
                Proposed by the foreman. Confirm or rename these themes before
                work is grouped under them.
              </p>
            </div>
            {resolvedThemesHref ? (
              <a
                href={resolvedThemesHref.href}
                target={resolvedThemesHref.external ? "_blank" : undefined}
                rel={resolvedThemesHref.external ? "noopener noreferrer" : undefined}
                data-testid="plan-board-proposed-themes-link"
                className="shrink-0 text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
              >
                Review themes in Knowledge
              </a>
            ) : null}
          </div>

          <ul className="m-0 flex list-none flex-col gap-2 border-t border-border-soft pt-3 p-0">
            {plan.proposed_themes.map((proposed, index) => (
              <li
                key={proposed.theme_id ?? `${proposed.title}-${index}`}
                className="flex min-w-0 flex-col gap-0.5 text-xs"
              >
                <span className="font-medium text-foreground">
                  {proposed.title}
                </span>
                {proposed.description ? (
                  <span className="break-words text-muted-foreground">
                    {proposed.description}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function PlanItemRow({
  item,
  ticketHref,
  ticketLabel,
  branchHref,
  prHref,
}: {
  item: PlanBoardItem;
  ticketHref?: (ticketId: string) => string | undefined;
  ticketLabel?: (ticketId: string) => string | undefined;
  branchHref?: (item: PlanBoardItem) => string | undefined;
  prHref?: (item: PlanBoardItem) => string | undefined;
}) {
  const stateStyle = ITEM_STATE_STYLES[item.state] ?? ITEM_STATE_STYLES.planned;
  const StateIcon = stateStyle.icon;

  const trimmedTicketId = item.ticket_id.trim();
  const resolvedTicketHref = trimmedTicketId
    ? safeHref(ticketHref?.(trimmedTicketId))
    : null;
  const displayTicketLabel = trimmedTicketId
    ? (ticketLabel?.(trimmedTicketId)?.trim() || trimmedTicketId)
    : "";

  const trimmedBranch = item.branch.trim();
  const resolvedBranchHref = trimmedBranch
    ? safeHref(branchHref?.(item))
    : null;

  const resolvedPrHref =
    safeHref(prHref?.(item)) ??
    (() => {
      const url = safeHttpUrl(item.pr_url);
      return url ? { href: url, external: true } : null;
    })();
  const prText = item.pr_number > 0 ? `#${item.pr_number}` : "Pull request";

  return (
    <li
      data-testid="plan-board-row"
      data-boop-touch=""
      data-item-id={item.id}
      data-item-state={item.state}
      className="flex min-w-0 flex-col gap-2.5 px-4 py-3"
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <span className="min-w-0 flex-1 break-words text-sm font-medium text-foreground">
          {item.title}
        </span>
        <Badge
          variant="outline"
          data-testid="plan-board-item-state"
          data-state={item.state}
          className={cn(
            "gap-1.5 rounded-sm bg-transparent px-1.5 py-0 font-medium",
            stateStyle.fg,
            stateStyle.border,
          )}
        >
          <StateIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0",
              stateStyle.pulse && "animate-[boop-pulse_1.2s_infinite]",
            )}
          />
          <span>{planItemStateLabel(item.state)}</span>
        </Badge>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <TicketIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="text-muted-foreground">Ticket:</span>
          {trimmedTicketId ? (
            resolvedTicketHref ? (
              <a
                href={resolvedTicketHref.href}
                target={resolvedTicketHref.external ? "_blank" : undefined}
                rel={resolvedTicketHref.external ? "noopener noreferrer" : undefined}
                data-testid="plan-board-item-ticket"
                data-boop-break=""
                className="font-mono text-link hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
              >
                {displayTicketLabel}
              </a>
            ) : (
              <code
                data-testid="plan-board-item-ticket"
                data-boop-break=""
                className="font-mono text-foreground"
              >
                {displayTicketLabel}
              </code>
            )
          ) : (
            <span
              data-testid="plan-board-item-ticket"
              className="text-muted-foreground"
            >
              No ticket
            </span>
          )}
        </span>

        <span className="inline-flex min-w-0 items-center gap-1.5">
          <GitBranchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="text-muted-foreground">Branch:</span>
          {trimmedBranch ? (
            resolvedBranchHref ? (
              <a
                href={resolvedBranchHref.href}
                target={resolvedBranchHref.external ? "_blank" : undefined}
                rel={resolvedBranchHref.external ? "noopener noreferrer" : undefined}
                data-testid="plan-board-item-branch"
                data-boop-break=""
                className="inline-flex min-w-0 items-center gap-1 font-mono text-link hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
              >
                <code data-boop-break="" className="font-mono">
                  {trimmedBranch}
                </code>
                {resolvedBranchHref.external ? (
                  <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
                ) : null}
              </a>
            ) : (
              <code
                data-testid="plan-board-item-branch"
                data-boop-break=""
                className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-foreground"
              >
                {trimmedBranch}
              </code>
            )
          ) : (
            <span
              data-testid="plan-board-item-branch"
              className="text-muted-foreground"
            >
              No branch yet
            </span>
          )}
        </span>

        <span className="inline-flex min-w-0 items-center gap-1.5">
          <GitPullRequestIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="text-muted-foreground">PR:</span>
          {resolvedPrHref ? (
            <a
              href={resolvedPrHref.href}
              target={resolvedPrHref.external ? "_blank" : undefined}
              rel={resolvedPrHref.external ? "noopener noreferrer" : undefined}
              data-testid="plan-board-item-pr"
              className="inline-flex items-center gap-1 font-mono text-link hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
            >
              <span>{prText}</span>
              {resolvedPrHref.external ? (
                <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
              ) : null}
            </a>
          ) : item.pr_number > 0 ? (
            <code
              data-testid="plan-board-item-pr"
              className="font-mono text-foreground"
            >
              #{item.pr_number}
            </code>
          ) : (
            <span
              data-testid="plan-board-item-pr"
              className="text-muted-foreground"
            >
              No PR yet
            </span>
          )}
        </span>
      </div>

      {item.scope || item.definition_of_done ? (
        <dl className="m-0 grid min-w-0 grid-cols-1 gap-2 border-t border-border-soft pt-2.5 text-xs">
          {item.scope ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              <dt className="font-medium text-muted-foreground">Scope</dt>
              <dd
                data-testid="plan-board-item-scope"
                className="m-0 whitespace-pre-wrap break-words text-foreground"
              >
                {item.scope}
              </dd>
            </div>
          ) : null}
          {item.definition_of_done ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              <dt className="font-medium text-muted-foreground">
                Definition of done
              </dt>
              <dd
                data-testid="plan-board-item-dod"
                className="m-0 whitespace-pre-wrap break-words text-foreground"
              >
                {item.definition_of_done}
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </li>
  );
}
