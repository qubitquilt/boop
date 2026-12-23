import type { ComponentType, SVGProps } from "react";
import { CpuIcon, EyeIcon, WrenchIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { cn } from "../lib/utils";

/**
 * Known runner profile display names (BOOP-548 / #1058).
 *
 * The wire values (`review`, `review-autofix`, …) are DNS-safe facets
 * stored in Postgres and hashed into K8s Job names. The consoles
 * always render the plain-language display name, never the raw wire
 * token. Frozen so no caller can mutate the shared label map.
 */
export const PROFILE_DISPLAY_NAMES: Readonly<Record<string, string>> = Object.freeze({
  review: "Review",
  "review-autofix": "Review with autofix",
  triage: "Triage",
  planning: "Planning",
  coding: "Coding",
  "coding-foreman": "Coding foreman",
  learning: "Learning",
});

/**
 * Map a runner profile wire name to its human display name.
 *
 * Known platform profiles return their settled display names; an
 * unknown wire name falls back to a title-cased human label with
 * hyphens and underscores turned into spaces.
 */
export function profileDisplayName(profile: string): string {
  const trimmed = profile.trim();
  if (!trimmed) return PROFILE_DISPLAY_NAMES.review!;
  const known = PROFILE_DISPLAY_NAMES[trimmed];
  if (known) return known;
  return trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

export type ProfilePermissionSummary = {
  reads: string[];
  writes: string[];
  canPush: boolean;
  pushSummary: string;
};

const PERMISSION_LABELS: Readonly<
  Record<string, { read: string; write: string }>
> = Object.freeze({
  contents: {
    read: "Repository files and git history",
    write: "Commits to the pull request branch",
  },
  pull_requests: {
    read: "Pull requests and review threads",
    write: "Pull request reviews and inline comments",
  },
  issues: {
    read: "Issues and issue comments",
    write: "Issue comments and labels",
  },
  checks: {
    read: "Check runs and commit statuses",
    write: "Check runs and commit statuses",
  },
  metadata: {
    read: "Repository metadata",
    write: "Repository metadata",
  },
  actions: {
    read: "Workflow runs and logs",
    write: "Workflow runs",
  },
  statuses: {
    read: "Commit statuses",
    write: "Commit statuses",
  },
});

function fallbackPermissionLabel(key: string): string {
  const words = key
    .split(/[-_\s]+/)
    .filter(Boolean)
    .join(" ");
  if (!words) return "Repository access";
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Translate a profile's GitHub installation token permissions and
 * repository scope into plain-language capabilities for the tenant
 * Runners settings view (BOOP-548).
 */
export function describeProfilePermissions(
  tokenPermissions: Record<string, string>,
  repositoryScope?: string,
): ProfilePermissionSummary {
  const reads: string[] = [];
  const writes: string[] = [];
  // Code-unit order, the order Array#sort used before S2871 required a
  // comparator: the rendered read/write lists keep their current order.
  const keys = Object.keys(tokenPermissions).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  for (const key of keys) {
    const access = tokenPermissions[key];
    if (access !== "read" && access !== "write") continue;
    const label = PERMISSION_LABELS[key];
    const readText = label ? label.read : fallbackPermissionLabel(key);
    const writeText = label ? label.write : fallbackPermissionLabel(key);
    if (!reads.includes(readText)) reads.push(readText);
    if (access === "write" && !writes.includes(writeText)) {
      writes.push(writeText);
    }
  }

  const canPush = tokenPermissions["contents"] === "write";
  const pushSummary = canPush
    ? repositoryScope === "full"
      ? "May push commits across installed repositories."
      : "May push commits to the pull request branch."
    : "Cannot push commits to the repository.";

  return { reads, writes, canPush, pushSummary };
}

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

function profileStyle(profile: string): { icon: Icon; classes: string } {
  switch (profile) {
    case "review":
      return {
        icon: EyeIcon,
        classes: "border-border bg-secondary text-secondary-foreground",
      };
    case "review-autofix":
      return {
        icon: WrenchIcon,
        classes: "border-tier-info-border bg-tier-info-bg text-tier-info",
      };
    default:
      return {
        icon: CpuIcon,
        classes: "border-border bg-muted text-foreground",
      };
  }
}

export type ProfileBadgeProps = {
  /** Runner profile wire name (e.g. `"review"`, `"review-autofix"`). */
  profile: string;
  className?: string;
};

/**
 * Shared runner profile badge rendered on runs feeds and run detail
 * headers in both consoles (BOOP-548 / #1058).
 *
 * The text carries the meaning — never color alone — and the display
 * name replaces the wire token. Its `data-testid` (`profile-badge`)
 * and `data-profile` attributes are stable API to the e2e suite.
 */
export function ProfileBadge({ profile, className }: ProfileBadgeProps) {
  const normalized = profile.trim() || "review";
  const label = profileDisplayName(normalized);
  const { icon: Icon, classes } = profileStyle(normalized);

  return (
    <Badge
      variant="outline"
      data-testid="profile-badge"
      data-profile={normalized}
      className={cn(
        "gap-1.5 rounded-sm px-1.5 py-0 font-medium",
        classes,
        className,
      )}
    >
      <Icon aria-hidden className="size-3 shrink-0" />
      <span>{label}</span>
    </Badge>
  );
}
