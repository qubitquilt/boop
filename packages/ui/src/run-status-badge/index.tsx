import type { ComponentType, SVGProps } from "react";
import {
  CheckIcon,
  CircleDotIcon,
  CircleIcon,
  ClockIcon,
  MinusIcon,
  PauseIcon,
  XIcon,
} from "lucide-react";

import type { components } from "@boop/api-client";

import { cn } from "../lib/utils";
import { Badge } from "../components/ui/badge";

type WireRunStatus = components["schemas"]["RunStatus"];

/** `canceled` is accepted permissively (BOOP-35 OQ-1). */
export type RunStatusBadgeStatus = WireRunStatus | "canceled";
export type RunStatusAudience = "operator" | "tenant";

export type RunStatusBadgeProps = {
  status: RunStatusBadgeStatus;
  /** Operator sees the wire words; tenant sees three words for four live states. */
  audience?: RunStatusAudience;
};

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/**
 * The operator vocabulary keeps every wire state distinct: a queued
 * run waits for a slot and a parked run waits for an event, so the
 * remedies differ. The runs feed's operator filter reads this map.
 */
export const RUN_STATUS_LABELS: Record<RunStatusBadgeStatus, string> = {
  pending: "Pending",
  queued: "Queued",
  running: "Running",
  parked: "Parked",
  succeeded: "Completed",
  failed: "Failed",
  canceled: "Canceled",
};

/**
 * The tenant vocabulary teaches three words for four live states.
 * Queued and parked both read Waiting; the sub-line carries the
 * difference. The tenant runs feed's filter options read this map.
 */
export const TENANT_RUN_STATUS_LABELS: Record<RunStatusBadgeStatus, string> = {
  pending: "Starting",
  queued: "Waiting",
  running: "Running",
  parked: "Waiting",
  succeeded: "Completed",
  failed: "Failed",
  canceled: "Canceled",
};

/** Visible tenant copy that tells two Waiting rows apart. */
export const RUN_STATUS_SUBLINES: Partial<Record<RunStatusBadgeStatus, string>> = {
  pending: "the review job is starting",
  queued: "for a free slot in this repository",
  parked: "for the review to finish, or for approval",
};

/** One tenant Waiting option matches both wire states before keyset pagination. */
export type TenantRunStatusFilterValue =
  | "pending"
  | "waiting"
  | "running"
  | "succeeded"
  | "failed"
  | "canceled";

export const TENANT_RUN_STATUS_FILTER_OPTIONS: readonly {
  value: TenantRunStatusFilterValue;
  label: string;
}[] = [
  { value: "pending", label: TENANT_RUN_STATUS_LABELS.pending },
  { value: "waiting", label: TENANT_RUN_STATUS_LABELS.queued },
  { value: "running", label: TENANT_RUN_STATUS_LABELS.running },
  { value: "succeeded", label: TENANT_RUN_STATUS_LABELS.succeeded },
  { value: "failed", label: TENANT_RUN_STATUS_LABELS.failed },
  { value: "canceled", label: TENANT_RUN_STATUS_LABELS.canceled },
];

export function runStatusLabel(
  status: RunStatusBadgeStatus,
  audience: RunStatusAudience = "operator",
): string {
  return (audience === "tenant" ? TENANT_RUN_STATUS_LABELS : RUN_STATUS_LABELS)[status];
}

// BOOP-35 278b: fixed colour + icon pair per state. The icon replaces
// the Unicode glyph: the UI font has no `○ ● ✓ ✕ —` glyphs, so those
// rendered as tofu boxes. Only a running state pulses; a queued run
// is not running. Queued reuses the pending palette on purpose.
const states: Record<
  RunStatusBadgeStatus,
  { fg: string; border: string; icon: Icon }
> = {
  pending: {
    fg: "text-status-pending-fg",
    border: "border-border",
    icon: CircleIcon,
  },
  queued: {
    fg: "text-status-pending-fg",
    border: "border-border",
    icon: ClockIcon,
  },
  running: {
    fg: "text-status-running-fg",
    border: "border-status-running-fg/40",
    icon: CircleDotIcon,
  },
  parked: {
    fg: "text-status-parked-fg",
    border: "border-status-parked-fg/40",
    icon: PauseIcon,
  },
  succeeded: {
    fg: "text-status-succeeded-fg",
    border: "border-tier-optional-border",
    icon: CheckIcon,
  },
  failed: {
    fg: "text-status-failed-fg",
    border: "border-tier-blocking-border",
    icon: XIcon,
  },
  canceled: {
    fg: "text-status-canceled-fg",
    border: "border-status-canceled-bg",
    icon: MinusIcon,
  },
};

export function RunStatusBadge({ status, audience = "operator" }: RunStatusBadgeProps) {
  const s = states[status] ?? states.pending;
  const Icon = s.icon;
  const label = runStatusLabel(status, audience);
  const subline = audience === "tenant" ? RUN_STATUS_SUBLINES[status] : undefined;
  return (
    <Badge
      variant="outline"
      data-testid={`run-status-${status}`}
      className={cn(
        "gap-1.5 rounded-sm bg-transparent px-1.5 py-0 font-medium",
        subline && "flex-col items-start gap-0.5",
        s.fg,
        s.border,
      )}
    >
      <span className="flex items-center gap-1.5">
        <Icon
          aria-hidden
          className={cn(status === "running" && "animate-[boop-pulse_1.2s_infinite]")}
        />
        {label}
      </span>
      {subline ? (
        <span className="pl-4 text-[length:var(--boop-font-size-2xs)] font-normal text-muted-foreground">
          {subline}
        </span>
      ) : null}
    </Badge>
  );
}
