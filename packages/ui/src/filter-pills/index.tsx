"use client";

import type { ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * The "All runs / Needs attention" tab-bar pattern from the
 * prototype. 40px tall, no border (the parent surface carries it),
 * underline indicator. Pairs with a trailing <IconButton> for the
 * filter popover.
 */
export type FilterPill = {
  key: string;
  label: string;
  /** Optional trailing badge (e.g. "1" attention count). */
  count?: number;
};

export type FilterPillsProps = {
  pills: FilterPill[];
  activeKey: string;
  onChange(key: string): void;
  trailing?: ReactNode;
};

export function FilterPills({
  pills,
  activeKey,
  onChange,
  trailing,
}: FilterPillsProps): ReactNode {
  return (
    <div className="flex h-10 items-center gap-4 px-3">
      {pills.map((p) => {
        const active = p.key === activeKey;
        return (
          <button
            key={p.key}
            type="button"
            onClick={() => onChange(p.key)}
            data-testid={`boop-filter-${p.key}`}
            className={cn(
              "relative inline-flex h-10 cursor-pointer items-center gap-1.5 bg-transparent p-0",
              "text-[length:var(--boop-font-size-sm)] font-medium",
              active ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {p.label}
            {p.count != null ? (
              <span className="rounded-full bg-tier-followup-bg px-1.5 text-[length:var(--boop-font-size-2xs)] text-tier-followup">
                {p.count}
              </span>
            ) : null}
            {active ? (
              <span
                aria-hidden
                className="absolute inset-x-0 bottom-0 h-px bg-primary"
              />
            ) : null}
          </button>
        );
      })}
      {trailing ? <div className="ml-auto flex">{trailing}</div> : null}
    </div>
  );
}
