import type { components } from "@boop/api-client";

import { cn } from "../lib/utils";
import { Badge } from "../components/ui/badge";

type RunStatus = components["schemas"]["RunStatus"];

export type RunStatusBadgeProps = {
  /** Spec enum is pending|running|succeeded|failed; "canceled" is supported permissively (BOOP-35 OQ-1). */
  status: RunStatus | "canceled";
};

// BOOP-35 278b: fixed colour + glyph pair per state. Dot-first to match
// the prototype's status-dot pattern; the word trails it. The running
// state pulses the dot.
//
// The colours are the status tokens, not the shadcn badge variants: a
// run status is a meaning, and the badge's `default` / `destructive`
// slots are not that vocabulary. The tint is transparent because the
// status sits on a table row, not on a card.
const states: Record<
  RunStatusBadgeProps["status"],
  { fg: string; border: string; glyph: string; label: string }
> = {
  pending: {
    fg: "text-status-pending-fg",
    border: "border-border",
    glyph: "○",
    label: "Pending",
  },
  running: {
    fg: "text-status-running-fg",
    border: "border-status-running-fg/40",
    glyph: "●",
    label: "Running",
  },
  succeeded: {
    fg: "text-status-succeeded-fg",
    border: "border-tier-optional-border",
    glyph: "✓",
    // BOOP-130: "succeeded" reads as a warning to a tenant —
    // something might have failed. "Completed" does not. Display
    // label only: the wire enum stays `succeeded` (types.gen and
    // the retrospective queries read the stored value).
    label: "Completed",
  },
  failed: {
    fg: "text-status-failed-fg",
    border: "border-tier-blocking-border",
    glyph: "✕",
    label: "Failed",
  },
  canceled: {
    fg: "text-status-canceled-fg",
    border: "border-status-canceled-bg",
    glyph: "—",
    label: "Canceled",
  },
};

export function RunStatusBadge({ status }: RunStatusBadgeProps) {
  const s = states[status] ?? states.pending;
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
      <span
        aria-hidden
        className={cn(status === "running" && "animate-[boop-pulse_1.2s_infinite]")}
      >
        {s.glyph}
      </span>
      {s.label}
    </Badge>
  );
}
