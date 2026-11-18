import type { ComponentType, SVGProps } from "react";
import {
  CheckIcon,
  CircleDotIcon,
  CircleIcon,
  ClockIcon,
  MinusIcon,
  XIcon,
} from "lucide-react";

import type { components } from "@boop/api-client";

import { cn } from "../lib/utils";
import { Badge } from "../components/ui/badge";

// The OpenAPI schema is named TrackedPRReviewStatus in the api-client
// (the badge is the consumer of that status). The spec values are
//   "none" | "in_flight" | "reviewed" | "skipped" | "failed"
// — we map them to friendlier display labels below.
type PrStatus = components["schemas"]["TrackedPRReviewStatus"];
// BOOP-539: `none` already covers both "never requested" and "waiting
// to start". The vocabulary gains its own word for the second case;
// the wire enum stays permissive here until a writer stamps it.
type PrBadgeStatus = PrStatus | "queued";

export type PrStatusBadgeProps = {
  status: PrBadgeStatus;
};

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/**
 * The display labels for the review status. The feed's filter options
 * read this map too, so a relabel (BOOP-130's succeeded → Completed
 * shape) cannot drift the filter from the badge.
 */
export const PR_STATUS_LABELS: Record<PrBadgeStatus, string> = {
  none: "Not reviewed",
  queued: "Queued",
  in_flight: "In flight",
  reviewed: "Reviewed",
  skipped: "Skipped",
  failed: "Failed",
};

// BOOP-35 278b: fixed colour + icon pair per state. The icon replaces
// the Unicode glyph the badge used to carry: Atkinson Hyperlegible
// Next has no `●`, `✓`, `✕`, or `—` glyph, so those rendered as tofu
// boxes in every browser. A lucide icon is the shape the styleguide
// promised and the shadcn icon library the package already ships.
const states: Record<
  PrBadgeStatus,
  { fg: string; bg: string; border: string; icon: Icon; label: string }
> = {
  none: {
    fg: "text-muted-foreground",
    bg: "bg-transparent",
    border: "border-border",
    icon: CircleIcon,
    label: PR_STATUS_LABELS.none,
  },
  queued: {
    fg: "text-status-pending-fg",
    bg: "bg-status-pending-bg",
    border: "border-transparent",
    icon: ClockIcon,
    label: PR_STATUS_LABELS.queued,
  },
  in_flight: {
    fg: "text-status-running-fg",
    bg: "bg-status-running-bg",
    border: "border-transparent",
    icon: CircleDotIcon,
    label: PR_STATUS_LABELS.in_flight,
  },
  reviewed: {
    fg: "text-status-succeeded-fg",
    bg: "bg-status-succeeded-bg",
    border: "border-transparent",
    icon: CheckIcon,
    label: PR_STATUS_LABELS.reviewed,
  },
  skipped: {
    fg: "text-text-faint",
    bg: "bg-transparent",
    border: "border-border",
    icon: MinusIcon,
    label: PR_STATUS_LABELS.skipped,
  },
  failed: {
    fg: "text-status-failed-fg",
    bg: "bg-status-failed-bg",
    border: "border-transparent",
    icon: XIcon,
    label: PR_STATUS_LABELS.failed,
  },
};

export function PrStatusBadge({ status }: PrStatusBadgeProps) {
  const s = states[status] ?? states.none;
  const Icon = s.icon;
  return (
    <Badge
      variant="outline"
      data-testid={`pr-status-${status.replace(/_/g, "-")}`}
      className={cn(
        "gap-1.5 rounded-sm px-1.5 py-0 font-medium",
        s.fg,
        s.bg,
        s.border,
      )}
    >
      <Icon
        aria-hidden
        className={cn(status === "in_flight" && "animate-[boop-pulse_1.2s_infinite]")}
      />
      {s.label}
    </Badge>
  );
}
