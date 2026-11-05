import type { ComponentType, SVGProps } from "react";
import { CircleDotIcon, CircleIcon, MinusIcon } from "lucide-react";

import { cn } from "../lib/utils";
import { Badge } from "../components/ui/badge";

/**
 * Tenant status. A tenant is active or paused — it is not a run, so the
 * run-status vocabulary ("Completed") was wrong on a tenant row.
 *
 * A status union rather than a nullable boolean, to match
 * RunStatusBadge and PrStatusBadge. `unknown` is the state before the
 * summary has loaded: the badge says so instead of guessing "Active".
 *
 * The glyph is a lucide icon, not a text character: the UI font has no
 * geometric-shape glyphs and drew tofu boxes for the shape characters
 * (BOOP-473). The `unknown` label is the word, not a dash, so the
 * state survives a font that has no dash either (BOOP-495).
 */
export type TenantStatus = "active" | "paused" | "unknown";

export type TenantStatusBadgeProps = {
  status: TenantStatus;
};

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

const states: Record<
  TenantStatus,
  { Icon: Icon; label: string; fg: string; testid: string }
> = {
  active: {
    Icon: CircleDotIcon,
    label: "Active",
    fg: "text-status-succeeded-fg",
    testid: "tenant-status-active",
  },
  paused: {
    Icon: CircleIcon,
    label: "Paused",
    fg: "text-muted-foreground",
    testid: "tenant-status-paused",
  },
  unknown: {
    Icon: MinusIcon,
    label: "Unknown",
    fg: "text-text-faint",
    testid: "tenant-status-unknown",
  },
};

export function TenantStatusBadge({ status }: TenantStatusBadgeProps) {
  const state = states[status];
  const Icon = state.Icon;
  return (
    <Badge
      variant="outline"
      data-testid={state.testid}
      className={cn(
        "gap-1.5 rounded-sm border-border bg-transparent px-1.5 py-0 font-medium",
        state.fg,
      )}
    >
      <Icon aria-hidden />
      {state.label}
    </Badge>
  );
}
