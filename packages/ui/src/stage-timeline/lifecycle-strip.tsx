import type { ReactNode } from "react";
import {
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

function stateToneClass(state: LifecycleWaypointState): string {
  switch (state) {
    case "completed":
      return "text-status-succeeded-fg";
    case "current":
      return "text-status-running-fg";
    case "failed":
      return "text-status-failed-fg";
    case "canceled":
    case "pending":
      return "text-status-pending-fg";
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
 * order as a semantic ordered list (`<ol>` / `<li>`) with `aria-current="step"`
 * on the current waypoint. Both consoles feed it plain props without casts.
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

  return (
    <nav
      aria-label={ariaLabel}
      data-testid="run-lifecycle-strip"
      className={cn("min-w-0", className)}
    >
      <ol className="m-0 flex list-none flex-wrap items-start gap-2 p-0">
        {waypoints.map((waypoint, index) => {
          const isCurrent = index === currentIndex;
          const relTime = formatLifecycleRelativeTime(waypoint.at, originMs, now);
          const hasPayload =
            showPayload &&
            waypoint.payload !== undefined &&
            Object.keys(waypoint.payload).length > 0;

          return (
            <li
              key={waypoint.key}
              data-testid={`lifecycle-waypoint-${waypoint.key}`}
              data-waypoint-state={waypoint.state}
              aria-current={isCurrent ? "step" : undefined}
              className={cn(
                "flex min-w-0 flex-col rounded-sm border bg-card px-2.5 py-1.5 text-xs",
                isCurrent ? "border-ring" : "border-border",
              )}
            >
              <div className="flex items-center gap-1.5">
                <span className={cn("inline-flex items-center", stateToneClass(waypoint.state))}>
                  {stateIcon(waypoint.state)}
                </span>
                <span className="font-medium text-foreground">{waypoint.label}</span>
                <span className="sr-only">({waypoint.state})</span>
              </div>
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
              {hasPayload ? (
                <details
                  data-testid={`lifecycle-payload-${waypoint.key}`}
                  className="mt-1.5"
                >
                  <summary
                    data-boop-touch=""
                    className="inline-flex min-h-7 cursor-pointer list-none items-center rounded-sm px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                  >
                    Payload
                  </summary>
                  <div className="mt-1.5 max-w-xs sm:max-w-sm">
                    <CodeBlock size="sm">
                      <CodeBlockContent
                        wrap
                        className="max-h-48"
                        aria-label={`${waypoint.label} payload`}
                      >
                        {JSON.stringify(waypoint.payload, null, 2)}
                      </CodeBlockContent>
                    </CodeBlock>
                  </div>
                </details>
              ) : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
