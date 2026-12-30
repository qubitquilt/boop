import type { ReactNode } from "react";
import {
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleIcon,
  CircleSlashIcon,
  LoaderCircleIcon,
} from "lucide-react";

import { CodeBlock, CodeBlockContent } from "../components/ui/code-block";
import { fmtDuration } from "../lib/duration";
import { cn } from "../lib/utils";

/**
 * Plain lifecycle waypoint state vocabulary matching the OpenAPI
 * `RunLifecycleWaypointState` enum without coupling `@boop/ui` to the
 * generated API client.
 */
export type LifecycleWaypointState =
  | "completed"
  | "current"
  | "failed"
  | "canceled"
  | "pending";

/** One lifecycle waypoint, as the strip renders it. */
export type LifecycleWaypoint = {
  key: string;
  label: string;
  state: LifecycleWaypointState;
  at?: string;
  /** Optional diagnostic payload (admin console only). */
  payload?: Record<string, unknown>;
};

export type RunLifecycleStripProps = {
  waypoints: LifecycleWaypoint[];
  /**
   * Reference epoch ms for relative times (e.g. "12s ago"). When omitted,
   * times are formatted relative to the first waypoint ("0ms", "+1.2s") so
   * SSR and static renders stay deterministic.
   */
  now?: number;
  /**
   * Render each waypoint's diagnostic payload behind an accessible disclosure.
   * Disabled by default so tenant views never expose admin diagnostics.
   */
  showPayload?: boolean;
  /** Accessible label for the lifecycle landmark. */
  ariaLabel?: string;
  className?: string;
};

export function formatLifecycleRelativeTime(
  at: string | undefined,
  originMs: number | null,
  now?: number,
): string | null {
  if (!at) return null;
  const parsed = Date.parse(at);
  if (Number.isNaN(parsed)) return null;

  if (now !== undefined && Number.isFinite(now)) {
    const delta = Math.max(0, now - parsed);
    if (delta < 1000) return "just now";
    const seconds = Math.floor(delta / 1000);
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  if (originMs === null) return null;
  const elapsed = Math.max(0, parsed - originMs);
  if (elapsed === 0) return "0ms";
  return `+${fmtDuration(elapsed)}`;
}

function stateNodeClass(state: LifecycleWaypointState): string {
  switch (state) {
    case "completed":
      return "border-status-succeeded-fg/40 bg-status-succeeded-bg text-status-succeeded-fg";
    case "current":
      return "border-status-running-fg bg-status-running-bg text-status-running-fg ring-2 ring-status-running-fg/20";
    case "failed":
      return "border-status-failed-fg/40 bg-status-failed-bg text-status-failed-fg";
    case "canceled":
      return "border-border bg-status-canceled-bg text-status-canceled-fg";
    case "pending":
      return "border-border bg-muted text-muted-foreground";
  }
}

function stateIcon(state: LifecycleWaypointState): ReactNode {
  switch (state) {
    case "completed":
      return <CircleCheckIcon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "current":
      return (
        <LoaderCircleIcon
          className="size-3.5 shrink-0 motion-safe:animate-spin"
          aria-hidden="true"
        />
      );
    case "failed":
      return <CircleAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "canceled":
      return <CircleSlashIcon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "pending":
      return <CircleIcon className="size-3.5 shrink-0" aria-hidden="true" />;
  }
}

/**
 * Shared run lifecycle strip (#1056).
 *
 * Renders the run's own lifecycle waypoints (received, routed, enqueued,
 * job submitted, running, parked, completed/failed/canceled) in chronological
 * order as a connected stepper (`<ol>` / `<li>`) with `aria-current="step"`
 * on the current waypoint. Diagnostic payloads (admin only) render in a
 * full-width disclosure section below the stepper so expanding JSON never
 * distorts the rail.
 */
export function RunLifecycleStrip({
  waypoints,
  now,
  showPayload = false,
  ariaLabel = "Run lifecycle",
  className,
}: RunLifecycleStripProps): ReactNode {
  if (waypoints.length === 0) return null;

  let originMs: number | null = null;
  for (const wp of waypoints) {
    if (!wp.at) continue;
    const parsed = Date.parse(wp.at);
    if (!Number.isNaN(parsed)) {
      originMs = parsed;
      break;
    }
  }

  const activeIdx = waypoints.findIndex((wp) => wp.state === "current");
  const currentIndex = activeIdx >= 0 ? activeIdx : waypoints.length - 1;

  const payloadWaypoints = showPayload
    ? waypoints.filter(
        (wp): wp is LifecycleWaypoint & { payload: Record<string, unknown> } =>
          wp.payload !== undefined && Object.keys(wp.payload).length > 0,
      )
    : [];

  return (
    <nav
      aria-label={ariaLabel}
      data-testid="run-lifecycle-strip"
      className={cn("min-w-0 rounded-md border border-border bg-card p-3 sm:p-4", className)}
    >
      <ol className="m-0 flex list-none flex-col gap-3 p-0 sm:flex-row sm:items-start sm:gap-0">
        {waypoints.map((waypoint, index) => {
          const isCurrent = index === currentIndex;
          const isFirst = index === 0;
          const isLast = index === waypoints.length - 1;
          const prevCompleted = index > 0 && waypoints[index - 1]?.state === "completed";
          const relTime = formatLifecycleRelativeTime(waypoint.at, originMs, now);

          return (
            <li
              key={waypoint.key}
              data-testid={`lifecycle-waypoint-${waypoint.key}`}
              data-waypoint-state={waypoint.state}
              aria-current={isCurrent ? "step" : undefined}
              className="relative flex min-w-0 flex-1 items-start gap-2.5 sm:flex-col sm:items-center sm:gap-2"
            >
              {/* Mobile vertical connector */}
              {!isLast ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute top-6 bottom-[-12px] left-3 w-px -translate-x-1/2 sm:hidden",
                    waypoint.state === "completed" ? "bg-status-succeeded-fg/40" : "bg-border",
                  )}
                />
              ) : null}

              {/* Desktop horizontal connector + node row */}
              <div className="flex shrink-0 items-center sm:w-full">
                <span
                  aria-hidden="true"
                  className={cn(
                    "hidden h-px flex-1 sm:block",
                    isFirst
                      ? "bg-transparent"
                      : prevCompleted
                        ? "bg-status-succeeded-fg/40"
                        : "bg-border",
                  )}
                />
                <span
                  className={cn(
                    "relative z-10 inline-flex size-6 shrink-0 items-center justify-center rounded-full border",
                    stateNodeClass(waypoint.state),
                  )}
                >
                  {stateIcon(waypoint.state)}
                </span>
                <span
                  aria-hidden="true"
                  className={cn(
                    "hidden h-px flex-1 sm:block",
                    isLast
                      ? "bg-transparent"
                      : waypoint.state === "completed"
                        ? "bg-status-succeeded-fg/40"
                        : "bg-border",
                  )}
                />
              </div>

              <div className="flex min-w-0 flex-col sm:items-center sm:px-1 sm:text-center">
                <span className="truncate text-xs font-medium text-foreground">
                  {waypoint.label}
                </span>
                <span className="sr-only">({waypoint.state})</span>
                {waypoint.at && relTime ? (
                  <time
                    dateTime={waypoint.at}
                    title={waypoint.at}
                    className="mt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground"
                  >
                    {relTime}
                  </time>
                ) : (
                  <span className="mt-0.5 text-[11px] text-muted-foreground">
                    {waypoint.state}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      {payloadWaypoints.length > 0 ? (
        <div className="mt-3 flex flex-col gap-1.5 border-t border-border/70 pt-2.5">
          <p className="m-0 text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
            Waypoint payloads
          </p>
          {payloadWaypoints.map((waypoint) => {
            const fieldCount = Object.keys(waypoint.payload).length;
            return (
              <details
                key={waypoint.key}
                data-testid={`lifecycle-payload-${waypoint.key}`}
                className="group rounded-sm border border-border/70 bg-muted/30"
              >
                <summary
                  data-boop-touch=""
                  className="flex min-h-7 cursor-pointer list-none items-center justify-between gap-2 rounded-sm px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <ChevronRightIcon
                      className="size-3.5 shrink-0 motion-safe:transition-transform group-open:rotate-90"
                      aria-hidden="true"
                    />
                    <span className="truncate text-foreground">{waypoint.label}</span>
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                    {fieldCount} {fieldCount === 1 ? "field" : "fields"}
                  </span>
                </summary>
                <div className="border-t border-border/70 p-2">
                  <CodeBlock size="sm">
                    <CodeBlockContent
                      wrap
                      className="max-h-56"
                      aria-label={`${waypoint.label} payload`}
                    >
                      {JSON.stringify(waypoint.payload, null, 2)}
                    </CodeBlockContent>
                  </CodeBlock>
                </div>
              </details>
            );
          })}
        </div>
      ) : null}
    </nav>
  );
}
