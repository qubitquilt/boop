"use client";

// BOOP-128: the tag primitive. Severity and lens were table
// columns that repeated the same two values down the page and
// could not be filtered; as tags they become the filter
// dimensions the findings and PR-detail views want.
//
// Tag renders one value; TagFilter renders the bar of tags for
// one dimension. The filter contract is "empty selection = no
// filter": every row shows until the reader clicks a tag, and
// clearing the selection is the way back. A count badge per tag
// keeps the empty state legible ("3 high · 12 info" before any
// click).

import type { ReactNode } from "react";

import { cn } from "../lib/utils";

export type TagProps = {
  value: string;
  /** Toggle state; undefined means the tag is display-only. */
  selected?: boolean;
  /** Row count behind this tag, rendered as a trailing badge. */
  count?: number;
  onClick?: () => void;
};

export function Tag({ value, selected, count, onClick }: TagProps): ReactNode {
  const interactive = typeof onClick === "function";
  const active = selected === true;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!interactive}
      data-testid={`boop-tag-${value}`}
      aria-pressed={interactive ? active : undefined}
      className={cn(
        "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5",
        "text-[length:var(--boop-font-size-2xs)] font-medium whitespace-nowrap",
        "transition-colors focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
        "disabled:cursor-default disabled:opacity-100",
        active
          ? "border-accent-foreground/30 bg-accent text-foreground"
          : "border-input bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground",
      )}
    >
      {value}
      {typeof count === "number" ? (
        <span className="text-muted-foreground tabular-nums">{count}</span>
      ) : null}
    </button>
  );
}

export type TagFilterProps = {
  /** The dimension's distinct values, newest-relevant order. */
  values: string[];
  /** Currently selected values; empty means "no filter". */
  selected: string[];
  counts?: Record<string, number>;
  onChange(next: string[]): void;
};

export function TagFilter({ values, selected, counts, onChange }: TagFilterProps): ReactNode {
  const toggle = (v: string) => {
    if (selected.includes(v)) {
      onChange(selected.filter((s) => s !== v));
    } else {
      onChange([...selected, v]);
    }
  };
  return (
    <div
      data-testid={`boop-tagfilter-${values.join("|") || "empty"}`}
      className="flex flex-wrap items-center gap-1.5"
    >
      {values.map((v) => (
        <Tag
          key={v}
          value={v}
          selected={selected.includes(v)}
          count={counts?.[v]}
          onClick={() => toggle(v)}
        />
      ))}
      {selected.length > 0 ? (
        <button
          type="button"
          onClick={() => onChange([])}
          data-testid="boop-tagfilter-clear"
          className="cursor-pointer px-1 py-0.5 text-[length:var(--boop-font-size-2xs)] text-muted-foreground hover:text-foreground"
        >
          clear
        </button>
      ) : null}
    </div>
  );
}
