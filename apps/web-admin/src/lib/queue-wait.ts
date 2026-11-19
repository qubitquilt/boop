import { fmtDuration } from "@boop/ui/lib/duration";
import { RUN_STATUS_LABELS, RUN_STATUS_SUBLINES } from "@boop/ui";
import type { RunStatusBadgeStatus } from "@boop/ui";

import type { components } from "@boop/api-client/admin";

/**
 * BOOP-541: the operator queue's time and copy rules, kept pure so the
 * "waited" and "running for" columns cannot drift apart.
 *
 * The wait is deliberately measured from `enqueued_at`, never from the
 * run row's `started_at` or `created_at`. A queued run has no start; the
 * enqueue stamp is the moment the review joined the queue (BOOP-547).
 */

/** A row in any of the three live states the queue reads. */
export type QueueRun = components["schemas"]["AdminRunRow"];

export type QueueSection = "queued" | "parked" | "running";

/**
 * The display cap for a wait. Past it the wait paints `tier-followup`
 * amber, never red: the cap is a ceiling, not a failure, and a queue
 * wait is not a failed run. This is a presentation threshold in this
 * console, not a platform setting or an orchestration deadline.
 */
export const LONG_WAIT_MS = 30 * 60 * 1000;

/**
 * Each section is bounded. The receiver feed is newest-first and caps a
 * page at 200 rows, so the queue walks up to QUEUE_FEED_PAGES pages to
 * reach older waits before it sorts, then shows at most QUEUE_ROW_LIMIT
 * rows. The walk is bounded so a deep queue cannot stall the page; the
 * bound applies to reads, while the view itself never lists every
 * queued run on the platform.
 */
export const QUEUE_FEED_LIMIT = 200;
export const QUEUE_FEED_PAGES = 4;
export const QUEUE_ROW_LIMIT = 25;

/** The feed page request for one section. Kept pure so the limit is testable. */
export function queueFeedQuery(section: QueueSection, cursor?: string | null): string {
  const qs = new URLSearchParams();
  qs.set("status", section);
  qs.set("limit", String(QUEUE_FEED_LIMIT));
  if (cursor) qs.set("cursor", cursor);
  return qs.toString();
}

/**
 * Sort a section's collected rows by wait descending and apply the
 * display cap. This is the same path the page uses, so a test with more
 * rows than the cap proves the cap is applied, not just declared.
 */
export function selectQueueRows(
  runs: readonly QueueRun[],
  section: QueueSection,
  now: number,
): QueueRun[] {
  return runs
    .filter((run) => run.status === section)
    .sort((a, b) => queueSortKey(section, b, now) - queueSortKey(section, a, now))
    .slice(0, QUEUE_ROW_LIMIT);
}

/** The operator word for a run with no runner. Never "Unroutable". */
export const NO_RUNNER_LABEL = "No runner";

function elapsedFrom(stamp: string | null | undefined, now: number): number | null {
  if (!stamp) return null;
  const at = new Date(stamp).getTime();
  if (Number.isNaN(at)) return null;
  return Math.max(0, now - at);
}

/** How long a queued or parked run has waited, from its enqueue stamp. */
export function waitedMs(run: { enqueued_at?: string | null }, now: number): number | null {
  return elapsedFrom(run.enqueued_at, now);
}

/** How long a running run has been executing, from its real start. */
export function runningForMs(run: { started_at?: string | null }, now: number): number | null {
  return elapsedFrom(run.started_at, now);
}

/**
 * A long wait is the only thing that earns colour in the queue. The
 * caller paints it with `text-tier-followup`; "running for" is never
 * passed through this predicate.
 */
export function isLongWait(ms: number | null): boolean {
  return ms != null && ms >= LONG_WAIT_MS;
}

/** The numeric sort key for a section: oldest wait first. */
export function queueSortKey(section: QueueSection, run: QueueRun, now: number): number {
  const ms = section === "running" ? runningForMs(run, now) : waitedMs(run, now);
  // Rows without a stamp sort last. The caller uses `now` captured once
  // on the server so every row is measured at the same instant.
  return ms == null ? -1 : ms;
}

/**
 * What a queued run waits behind: the per-repository Lease. The queue
 * serialises reviews because every Job of a repo shares one working
 * tree, so the thing waited for is a free slot in that repo.
 */
export function waitBehind(run: QueueRun): string {
  return `for a free slot in ${run.owner}/${run.repo}`;
}

/**
 * A parked run's reason comes from the shared operator subline. The
 * map is the one BOOP-539 landed in `@boop/ui`; the queue never invents
 * its own wording for a parked state.
 */
export function parkReason(): string {
  return RUN_STATUS_SUBLINES.parked ?? "for the review to finish, or for approval";
}

/** The operator state word. An unknown state reads "No runner". */
export function queueStateLabel(status: string): string {
  return RUN_STATUS_LABELS[status as RunStatusBadgeStatus] ?? NO_RUNNER_LABEL;
}

/** The copy a section shows when its filter returns nothing. */
export function queueEmptyCopy(section: QueueSection): { title: string; description: string } {
  switch (section) {
    case "queued":
      return {
        title: "No queued runs",
        description:
          "Nothing matches the queued filter. This view lists reviews waiting for a free slot in a repository, longest wait first.",
      };
    case "parked":
      return {
        title: "No parked runs",
        description:
          "Nothing matches the parked filter. This view lists reviews waiting for an event, each with its park reason.",
      };
    case "running":
      return {
        title: "No running runs",
        description:
          "Nothing matches the running filter. This view lists Jobs in flight, shown beside the waits for contrast; their age is not a wait.",
      };
  }
}

/**
 * The wait cell's presentational rule. Returning the label and whether
 * it is long keeps the colour decision in one place: only `waited`
 * calls this, never `running for`.
 */
export function waitCell(run: QueueRun, now: number | null): { text: string; long: boolean } | null {
  if (now == null) return null;
  const ms = waitedMs(run, now);
  if (ms == null) return null;
  return { text: fmtDuration(ms), long: isLongWait(ms) };
}

/** The running-for cell, never coloured: a long-running Job is normal. */
export function runningForCell(run: QueueRun, now: number | null): string | null {
  if (now == null) return null;
  const ms = runningForMs(run, now);
  if (ms == null) return null;
  return fmtDuration(ms);
}
