import type { ComponentType, SVGProps } from "react";
import {
  CheckIcon,
  CircleDotIcon,
  CircleIcon,
  MinusIcon,
  XIcon,
} from "lucide-react";

import type { components } from "@boop/api-client";

import { cn } from "../lib/utils";
import { Badge } from "../components/ui/badge";

type RunStatus = components["schemas"]["RunStatus"];

export type RunStatusBadgeProps = {
  /** Spec enum is pending|running|succeeded|failed; "canceled" is supported permissively (BOOP-35 OQ-1). */
  status: RunStatus | "canceled";
};

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/**
 * The display labels for a run status. The runs feed's filter options
 * read this map too, so a relabel cannot drift the filter from the
 * badge. The wire enum stays `succeeded`; the display label is the
 * tenant-facing "Completed" (BOOP-130).
 */
export const RUN_STATUS_LABELS: Record<RunStatusBadgeProps["status"], string> = {
  pending: "Pending",
  running: "Running",
  succeeded: "Completed",
  failed: "Failed",
  canceled: "Canceled",
};

// BOOP-35 278b: fixed colour + icon pair per state. The icon replaces
// the Unicode glyph: the UI font has no `○ ● ✓ ✕ —` glyphs, so those
// rendered as tofu boxes. The running state pulses its icon.
//
// The colours are the status tokens, not the shadcn badge variants: a
// run status is a meaning, and the badge's `default` / `destructive`
// slots are not that vocabulary. The tint is transparent because the
// status sits on a table row, not on a card.
const states: Record<
  RunStatusBadgeProps["status"],
  { fg: string; border: string; icon: Icon; label: string }
> = {
  pending: {
    fg: "text-status-pending-fg",
    border: "border-border",
    icon: CircleIcon,
    label: RUN_STATUS_LABELS.pending,
  },
  running: {
    fg: "text-status-running-fg",
    border: "border-status-running-fg/40",
    icon: CircleDotIcon,
    label: RUN_STATUS_LABELS.running,
  },
  succeeded: {
    fg: "text-status-succeeded-fg",
    border: "border-tier-optional-border",
    icon: CheckIcon,
    // BOOP-130: "succeeded" reads as a warning to a tenant —
    // something might have failed. "Completed" does not. Display
    // label only: the wire enum stays `succeeded` (types.gen and
    // the retrospective queries read the stored value).
    label: RUN_STATUS_LABELS.succeeded,
  },
  failed: {
    fg: "text-status-failed-fg",
    border: "border-tier-blocking-border",
    icon: XIcon,
    label: RUN_STATUS_LABELS.failed,
  },
  canceled: {
    fg: "text-status-canceled-fg",
    border: "border-status-canceled-bg",
    icon: MinusIcon,
    label: RUN_STATUS_LABELS.canceled,
  },
};

export function RunStatusBadge({ status }: RunStatusBadgeProps) {
  const s = states[status] ?? states.pending;
  const Icon = s.icon;
  return (
    <Badge
      variant="outline"
      data-testid={`run-status-${status}`}
      className={cn(
        "gap-1.5 rounded-sm bg-transparent px-1.5 py-0 font-medium",
        s.fg,
        s.border,
      )}
    >
      <Icon
        aria-hidden
        className={cn(status === "running" && "animate-[boop-pulse_1.2s_infinite]")}
      />
      {s.label}
    </Badge>
  );
}
