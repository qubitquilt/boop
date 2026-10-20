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

// BOOP-35 278b: fixed colour + glyph pair per state. The marketing copy
// in PrStatusBadge stays short — it sits inside a row, not a hero.
const states: Record<
  PrStatus,
  { fg: string; bg: string; border: string; glyph: string; label: string }
> = {
  none: {
    fg: "text-muted-foreground",
    bg: "bg-transparent",
    border: "border-border",
    glyph: "○",
    label: "Not reviewed",
  },
  in_flight: {
    fg: "text-status-running-fg",
    bg: "bg-status-running-bg",
    border: "border-transparent",
    glyph: "●",
    label: "In flight",
  },
  reviewed: {
    fg: "text-status-succeeded-fg",
    bg: "bg-status-succeeded-bg",
    border: "border-transparent",
    glyph: "✓",
    label: "Reviewed",
  },
  skipped: {
    fg: "text-text-faint",
    bg: "bg-transparent",
    border: "border-border",
    glyph: "—",
    label: "Skipped",
  },
  failed: {
    fg: "text-status-failed-fg",
    bg: "bg-status-failed-bg",
    border: "border-transparent",
    glyph: "✕",
    label: "Failed",
  },
};

export function PrStatusBadge({ status }: PrStatusBadgeProps) {
  const s = states[status] ?? states.none;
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
      <span
        aria-hidden
        className={cn(status === "in_flight" && "animate-[boop-pulse_1.2s_infinite]")}
      >
        {s.glyph}
      </span>
      {s.label}
    </Badge>
  );
}
