import { cn } from "../lib/utils";
import { Badge } from "../components/ui/badge";

/**
 * Tenant status. A tenant is active or paused — it is not a run, so the
 * run-status vocabulary ("Completed") was wrong on a tenant row.
 *
 * `paused: null` is the state before the summary has loaded: the badge
 * says so instead of guessing "Active", which is what the two admin
 * copies drifted into doing.
 */
export type TenantStatusBadgeProps = {
  paused: boolean | null;
};

const states = {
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
} as const;

export function TenantStatusBadge({ paused }: TenantStatusBadgeProps) {
  const s = paused == null ? states.unknown : paused ? states.paused : states.active;
  return (
    <Badge
      variant="outline"
      data-testid={s.testid}
      className={cn(
        "gap-1.5 rounded-sm border-border bg-transparent px-1.5 py-0 font-medium",
        s.fg,
      )}
    >
      <span aria-hidden>{s.glyph}</span>
      {s.label}
    </Badge>
  );
}
