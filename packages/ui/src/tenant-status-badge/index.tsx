import { cn } from "../lib/utils";
import { Badge } from "../components/ui/badge";

/**
 * Tenant status. A tenant is active or paused — it is not a run, so the
 * run-status vocabulary ("Completed") was wrong on a tenant row.
 *
 * A status union rather than a nullable boolean, to match
 * RunStatusBadge and PrStatusBadge. `unknown` is the state before the
 * summary has loaded: the badge says so instead of guessing "Active".
 */
export type TenantStatus = "active" | "paused" | "unknown";

export type TenantStatusBadgeProps = {
  status: TenantStatus;
};

const states: Record<
  TenantStatus,
  { glyph: string; label: string; fg: string; testid: string }
> = {
  active: {
    glyph: "●",
    label: "Active",
    fg: "text-status-succeeded-fg",
    testid: "tenant-status-active",
  },
  paused: {
    glyph: "○",
    label: "Paused",
    fg: "text-muted-foreground",
    testid: "tenant-status-paused",
  },
  unknown: {
    glyph: "○",
    label: "—",
    fg: "text-text-faint",
    testid: "tenant-status-unknown",
  },
};

export function TenantStatusBadge({ status }: TenantStatusBadgeProps) {
  const state = states[status];
  return (
    <Badge
      variant="outline"
      data-testid={state.testid}
      className={cn(
        "gap-1.5 rounded-sm border-border bg-transparent px-1.5 py-0 font-medium",
        state.fg,
      )}
    >
      <span aria-hidden>{state.glyph}</span>
      {state.label}
    </Badge>
  );
}
