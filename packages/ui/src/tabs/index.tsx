"use client";

import type { ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * Underline-style tabs. The active tab gets a 1px accent-color bar
 * at the bottom. The component is a thin wrapper — callers manage
 * the `activeKey` themselves and pass the `tabs` prop. This matches
 * the prototype's `.tabs` pattern: 40px tall, 21px gap, accent
 * underline.
 *
 * The visual is BoopPr's own, not the shadcn `Tabs`: the shadcn one
 * is a filled pill, and the console's tab bar is an underline rule on
 * a bordered bar. The shadcn component is in the registry for the
 * surfaces that want the pill.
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
      className="flex min-h-10 items-stretch gap-5 border-y border-border bg-background px-6"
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
            className={cn(
              "relative inline-flex cursor-pointer items-center gap-1.5 bg-transparent p-0",
              "text-[length:var(--boop-font-size-sm)] font-medium",
              active ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {t.label}
            {t.badge != null ? (
              <span className="rounded-full bg-popover px-1.5 text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                {t.badge}
              </span>
            ) : null}
            {active ? (
              <span
                aria-hidden
                className="absolute inset-x-0 -bottom-px h-px bg-primary"
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
