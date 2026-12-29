import type { components } from "@boop/api-client";

import { formatConfidence } from "../acceptance-strip";
import { Badge } from "../components/ui/badge";
import { cn } from "../lib/utils";

/**
 * The knowledge entry list (BOOP-575 / #1065).
 *
 * One entry is one thing Boop learned, and it is only worth reading if
 * the reader can check where it came from. Every rendered entry carries
 * its theme, its run, its ticket or commit when present, the pull request
 * when present, when it was learned, and the runner's confidence.
 *
 * The trust envelope (docs/references/2026-12-24-learning-trust-envelope.md)
 * forbids an entry with no run behind it and forbids unattributed impact
 * claims or unmeasured goal progress. The primitive enforces the display
 * half of that contract: a runless entry is not rendered, impact is shown
 * only when a ticket or PR is on the entry, and goal progress is shown
 * only when the entry names a goal.
 */

export type KnowledgeEntryItem = components["schemas"]["KnowledgeEntry"];

/** Entries that can be shown with provenance. */
export function visibleKnowledgeEntries(
  entries: readonly KnowledgeEntryItem[],
): KnowledgeEntryItem[] {
  return entries.filter(
    (entry) =>
      Boolean(entry.run_id?.trim()) &&
      Boolean(entry.theme_id?.trim()) &&
      Boolean(entry.body?.trim()) &&
      Number.isFinite(entry.confidence),
  );
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/**
 * The learned time in UTC, formatted without a locale so the server
 * render and the browser render agree (the same rule as
 * formatThemeChangedAt in the theme list).
 */
export function formatLearnedAt(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  const utc = parsed.toISOString();
  const month = MONTHS[Number(utc.slice(5, 7)) - 1] ?? "";
  return `${Number(utc.slice(8, 10))} ${month} ${utc.slice(0, 4)}, ${utc.slice(11, 16)} UTC`;
}

/** The short form of a commit sha, for the provenance line. */
export function shortCommitSha(sha: string): string {
  return sha.trim().slice(0, 7);
}

/**
 * The knowledge entries, newest first as the API returns them.
 *
 * Every piece of provenance wraps on its own so the list stays readable
 * at 390px: the entry text is never squeezed beside a fixed-width column
 * of metadata.
 */
export function KnowledgeEntryList({
  entries,
  themeTitle,
  runHref,
  ticketHref,
  goalHref,
  prHref,
  className,
}: {
  entries: readonly KnowledgeEntryItem[];
  /** The confirmed theme's title, when the caller has it. */
  themeTitle?: string;
  runHref?: (runId: string) => string;
  ticketHref?: (ticketId: string) => string;
  goalHref?: (goalId: string) => string;
  prHref?: (prRef: string) => string | undefined;
  className?: string;
}) {
  const visible = visibleKnowledgeEntries(entries);
  if (visible.length === 0) return null;

  return (
    <ul
      data-testid="knowledge-entries"
      className={cn(
        "m-0 flex list-none flex-col divide-y divide-border p-0",
        className,
      )}
    >
      {visible.map((entry) => {
        const run = runHref?.(entry.run_id);
        const ticket = entry.ticket_id?.trim() ? ticketHref?.(entry.ticket_id) : undefined;
        const pr = entry.pr_ref?.trim() ? prHref?.(entry.pr_ref) : undefined;
        const goal = entry.goal_id?.trim() ? goalHref?.(entry.goal_id) : undefined;
        const hasImpactEvidence = Boolean(
          entry.ticket_id?.trim() || entry.pr_ref?.trim(),
        );
        const learnedAt = formatLearnedAt(entry.learned_at);
        return (
          <li
            key={entry.id}
            data-testid="knowledge-entry"
            className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0"
          >
            <p className="m-0 whitespace-pre-wrap break-words text-sm text-foreground">
              {entry.body}
            </p>
            <div
              data-testid="knowledge-entry-provenance"
              className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
            >
              <Badge
                variant="outline"
                className="max-w-full whitespace-normal break-words font-normal"
              >
                {themeTitle || entry.theme_id}
              </Badge>
              <span className="min-w-0 break-all">
                {run ? (
                  <a
                    href={run}
                    className="font-mono text-link hover:underline"
                  >
                    Run {entry.run_id}
                  </a>
                ) : (
                  <>Run {entry.run_id}</>
                )}
              </span>
              {entry.ticket_id?.trim() ? (
                <span className="min-w-0 break-all">
                  {ticket ? (
                    <a href={ticket} className="font-mono text-link hover:underline">
                      Ticket {entry.ticket_id}
                    </a>
                  ) : (
                    <>Ticket {entry.ticket_id}</>
                  )}
                </span>
              ) : null}
              {entry.pr_ref?.trim() ? (
                <span className="min-w-0 break-all font-mono">
                  {pr ? (
                    <a href={pr} className="text-link hover:underline">
                      PR {entry.pr_ref}
                    </a>
                  ) : (
                    <>PR {entry.pr_ref}</>
                  )}
                </span>
              ) : null}
              {entry.commit_sha?.trim() ? (
                <span className="font-mono">Commit {shortCommitSha(entry.commit_sha)}</span>
              ) : null}
              {learnedAt ? <span>Learned {learnedAt}</span> : null}
              <span>Confidence {formatConfidence(entry.confidence)}</span>
            </div>
            {hasImpactEvidence && entry.impact?.trim() ? (
              <p className="m-0 break-words text-xs text-muted-foreground">
                Impact: {entry.impact}
              </p>
            ) : null}
            {entry.goal_id?.trim() && entry.goal_progress?.trim() ? (
              <p className="m-0 break-words text-xs text-muted-foreground">
                Goal progress: {entry.goal_progress}
                {goal ? (
                  <>
                    {" "}
                    <a href={goal} className="font-mono text-link hover:underline">
                      ({entry.goal_id})
                    </a>
                  </>
                ) : (
                  <> ({entry.goal_id})</>
                )}
              </p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
