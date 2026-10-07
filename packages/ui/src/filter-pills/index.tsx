"use client";

import type { ReactNode } from "react";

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
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "var(--boop-spacing-lg)",
        height: "var(--boop-tabbar-height)",
        padding: "0 var(--boop-spacing-md)",
      }}
    >
      {pills.map((p) => {
        const active = p.key === activeKey;
        return (
          <button
            key={p.key}
            type="button"
            onClick={() => onChange(p.key)}
            data-testid={`boop-filter-${p.key}`}
            style={{
              position: "relative",
              height: "var(--boop-tabbar-height)",
              padding: 0,
              border: 0,
              background: "transparent",
              color: active ? "var(--boop-fg)" : "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-sm)",
              fontWeight: 500,
              cursor: "pointer",
              fontFamily: "inherit",
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
            }}
          >
            {p.label}
            {p.count != null ? (
              <span
                style={{
                  background: "var(--boop-followup-bg)",
                  color: "var(--boop-followup)",
                  borderRadius: "var(--boop-radius-pill)",
                  padding: "0 5px",
                  fontSize: "var(--boop-font-size-2xs)",
                }}
              >
                {p.count}
              </span>
            ) : null}
            {active ? (
              <span
                aria-hidden
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: 1,
                  background: "var(--boop-accent)",
                }}
              />
            ) : null}
          </button>
        );
      })}
      {trailing ? (
        <div style={{ marginLeft: "auto", display: "flex" }}>{trailing}</div>
      ) : null}
    </div>
  );
}
