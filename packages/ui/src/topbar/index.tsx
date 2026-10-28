import type { ReactNode } from "react";

import { ThemeToggle } from "../theme-toggle";

/**
 * The 59px-tall topbar. Left: breadcrumbs (eyebrow text + chevron
 * + page title). Right: the theme toggle, then an actions slot
 * (search trigger, buttons).
 */
export type TopbarProps = {
  /** Eyebrow text (lighter, on the left, e.g. "Reviews"). */
  eyebrow: string;
  /** The current page title (after the chevron). */
  title: string;
  /** Right-side actions (search, GitHub button, primary CTA). */
  actions?: ReactNode;
};

function Chevron(): ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="m9 18 6-6-6-6"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Topbar({ eyebrow, title, actions }: TopbarProps): ReactNode {
  return (
    <header
      data-testid="boop-topbar"
      style={{
        height: "var(--boop-topbar-height)",
        minHeight: "var(--boop-topbar-height)",
        borderBottom: "1px solid var(--boop-border)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "0 var(--boop-gutter)",
        background: "var(--boop-surface-2)",
        gap: "var(--boop-spacing-md)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          fontSize: "var(--boop-font-size-sm)",
          // The actions slot is the part that must never be
          // squeezed; the breadcrumb truncates instead.
          minWidth: 0,
          overflow: "hidden",
        }}
      >
        <span
          data-boop-rail-hide
          style={{ color: "var(--boop-fg-muted)", flexShrink: 0 }}
        >
          {eyebrow}
        </span>
        <span
          data-boop-rail-hide
          style={{ color: "var(--boop-fg-disabled)", flexShrink: 0 }}
        >
          <Chevron />
        </span>
        <h1
          data-boop-break
          style={{
            color: "var(--boop-fg-soft)",
            fontWeight: 500,
            minWidth: 0,
            // The topbar's page title is the page's h1: the consoles
            // render no other page-level heading, so this element is
            // the heading outline's root for ~20 pages. It was a
            // <strong>, which left those pages without an h1 at all.
            margin: 0,
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          {title}
        </h1>
      </div>
      {actions ? (
        <div
          style={{
            display: "flex",
            gap: 7,
            alignItems: "center",
            flexShrink: 0,
          }}
        >
          {actions}
        </div>
      ) : null}
      <div
        style={{
          display: "flex",
          gap: 7,
          alignItems: "center",
          flexShrink: 0,
        }}
      >
        <ThemeToggle />
      </div>
    </header>
  );
}
