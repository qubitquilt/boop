"use client";

import type { ReactNode } from "react";

/**
 * Underline-style tabs. The active tab gets a 1px accent-color bar
 * at the bottom. The component is a thin wrapper — callers manage
 * the `activeKey` themselves and pass the `tabs` prop. This matches
 * the prototype's `.tabs` pattern: 40px tall, 21px gap, accent
 * underline.
 */
export type Tab = {
  key: string;
  label: string;
  badge?: ReactNode;
};

export type TabsProps = {
  tabs: Tab[];
  activeKey: string;
  onChange(key: string): void;
};

export function Tabs({ tabs, activeKey, onChange }: TabsProps): ReactNode {
  return (
    <div
      role="tablist"
      style={{
        height: "var(--boop-tabbar-height)",
        minHeight: "var(--boop-tabbar-height)",
        padding: "0 var(--boop-spacing-xl)",
        borderTop: "1px solid var(--boop-border)",
        borderBottom: "1px solid var(--boop-border)",
        display: "flex",
        gap: 21,
        alignItems: "stretch",
        background: "var(--boop-bg)",
      }}
    >
      {tabs.map((t) => {
        const active = t.key === activeKey;
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(t.key)}
            data-testid={`boop-tab-${t.key}`}
            style={{
              position: "relative",
              border: 0,
              background: "transparent",
              padding: 0,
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
            {t.label}
            {t.badge != null ? (
              <span
                style={{
                  background: "var(--boop-surface-2)",
                  padding: "0 5px",
                  borderRadius: "var(--boop-radius-pill)",
                  color: "var(--boop-fg-muted)",
                  fontSize: "var(--boop-font-size-2xs)",
                }}
              >
                {t.badge}
              </span>
            ) : null}
            {active ? (
              <span
                aria-hidden
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: -1,
                  height: 1,
                  background: "var(--boop-accent)",
                }}
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
