"use client";

// BOOP-379: the tag primitive. Severity and lens were table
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
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "2px 10px",
        borderRadius: 999,
        border: `1px solid ${active ? "var(--boop-accent-on-soft)" : "var(--boop-border-strong)"}`,
        background: active ? "var(--boop-accent-soft, rgba(139,124,246,0.16))" : "transparent",
        color: active ? "var(--boop-fg)" : "var(--boop-fg-soft)",
        fontSize: "var(--boop-font-size-2xs)",
        fontFamily: "inherit",
        cursor: interactive ? "pointer" : "default",
        whiteSpace: "nowrap",
      }}
    >
      {value}
      {typeof count === "number" ? (
        <span
          style={{
            color: "var(--boop-fg-faint)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {count}
        </span>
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
      style={{
        display: "flex",
        alignItems: "center",
        gap: "var(--boop-spacing-xs, 6px)",
        flexWrap: "wrap",
      }}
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
          style={{
            background: "transparent",
            border: 0,
            color: "var(--boop-fg-faint)",
            fontSize: "var(--boop-font-size-2xs)",
            cursor: "pointer",
            fontFamily: "inherit",
            padding: "2px 4px",
          }}
        >
          clear
        </button>
      ) : null}
    </div>
  );
}
