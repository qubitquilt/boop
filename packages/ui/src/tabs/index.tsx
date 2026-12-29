"use client";

import { useRef, type KeyboardEvent, type ReactNode } from "react";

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
 *
 * BOOP-478: the bar is a real tablist. Arrow keys (with wrap) plus
 * Home/End move the selection, focus follows with a roving tabindex
 * (the pattern the FeedbackForm rating radiogroup uses), every tab
 * carries an `id`, and `aria-controls` points at the panel. The panel
 * id convention is `boop-tabpanel-<key>`: the page that renders the
 * bar gives the visible panel that id with `role="tabpanel"` and
 * `aria-labelledby` — the run detail page in both consoles does.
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
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const move = (index: number) => {
    const tab = tabs[index];
    if (!tab) return;
    buttonRefs.current[index]?.focus();
    onChange(tab.key);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = tabs.length - 1;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = index === last ? 0 : index + 1;
    else if (e.key === "ArrowLeft") next = index === 0 ? last : index - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    if (next === null) return;
    e.preventDefault();
    move(next);
  };

  return (
    <div
      role="tablist"
      aria-orientation="horizontal"
      data-boop-tabs-scroll=""
      className="flex min-h-10 max-w-full items-stretch gap-5 overflow-x-auto border-y border-border bg-background px-[var(--boop-gutter)]"
    >
      {tabs.map((t, i) => {
        const active = t.key === activeKey;
        return (
          <button
            key={t.key}
            ref={(el) => {
              buttonRefs.current[i] = el;
            }}
            id={`boop-tab-${t.key}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`boop-tabpanel-${t.key}`}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(t.key)}
            onKeyDown={(e) => onKeyDown(e, i)}
            data-testid={`boop-tab-${t.key}`}
            data-boop-touch=""
            className={cn(
              "relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-sm bg-transparent py-2 text-[length:var(--boop-font-size-sm)] font-medium whitespace-nowrap",
              "transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
            {t.badge != null ? (
              <span className="rounded-sm bg-popover px-1.5 text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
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
