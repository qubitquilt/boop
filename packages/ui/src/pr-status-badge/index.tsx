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

// The OpenAPI schema is named TrackedPRReviewStatus in the api-client
// (the badge is the consumer of that status). The spec values are
//   "none" | "in_flight" | "reviewed" | "skipped" | "failed"
// — we map them to friendlier display labels below.
type PrStatus = components["schemas"]["TrackedPRReviewStatus"];

export type PrStatusBadgeProps = {
  status: PrStatus;
};

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

// BOOP-35 278b: fixed colour + icon pair per state. The icon replaces
// the Unicode glyph the badge used to carry: Atkinson Hyperlegible
// Next has no `●`, `✓`, `✕`, or `—` glyph, so those rendered as tofu
// boxes in every browser. A lucide icon is the shape the styleguide
// promised and the shadcn icon library the package already ships.
const states: Record<
  PrStatus,
  { fg: string; bg: string; border: string; icon: Icon; label: string }
> = {
  none: {
    fg: "text-muted-foreground",
    bg: "bg-transparent",
    border: "border-border",
    icon: CircleIcon,
    label: "Not reviewed",
  },
  in_flight: {
    fg: "text-status-running-fg",
    bg: "bg-status-running-bg",
    border: "border-transparent",
    icon: CircleDotIcon,
    label: "In flight",
  },
  reviewed: {
    fg: "text-status-succeeded-fg",
    bg: "bg-status-succeeded-bg",
    border: "border-transparent",
    icon: CheckIcon,
    label: "Reviewed",
  },
  skipped: {
    fg: "text-text-faint",
    bg: "bg-transparent",
    border: "border-border",
    icon: MinusIcon,
    label: "Skipped",
  },
  failed: {
    fg: "text-status-failed-fg",
    bg: "bg-status-failed-bg",
    border: "border-transparent",
    icon: XIcon,
    label: "Failed",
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
