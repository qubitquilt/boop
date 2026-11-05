"use client";

import type { CSSProperties, MouseEvent, ReactNode } from "react";

import { Avatar } from "../avatar";
import { BoopMascot } from "../brand/mascot";
import { IconButton } from "../icon-button";
import { SpendingBar } from "../spending-bar";

/**
 * The 234px left sidebar + the main pane:
 *
 *  - workspace switcher at the top (29×29 brand mark + name + chevron)
 *  - primary nav (Reviews, Runs, Repositories, Insights)
 *  - "WORKSPACE" section header + nav (Members, Review rules, Settings)
 *  - usage card (monthly reviews + bar + "view usage" link)
 *  - user row (avatar + name + more) at the bottom
 *
 * The main pane is a flex column: topbar + content. The caller
 * provides both.
 */

export type AppShellNavItem = {
  key: string;
  label: string;
  icon: ReactNode;
  /** Optional count badge (e.g. "12" reviews). */
  count?: number;
  /**
   * Navigation target. When set the item renders as a real anchor
   * (middle-click / cmd-click / status-bar URL work). Pair with
   * onClick for SPA routing: `onClick={(e) => { e.preventDefault();
   * router.push(href); }}`. When unset the item renders as a
   * button and onClick alone drives it.
   */
  href?: string;
  /** Receives the DOM event (anchors need preventDefault for SPA routing). */
  onClick?(event: MouseEvent<HTMLElement>): void;
};

export type AppShellSection = {
  /** Optional small caps header. */
  label?: string;
  items: AppShellNavItem[];
};

export type AppShellProps = {
  /**
   * Workspace identity — the brand mark + tenant / org name.
   *
   * The mark is the vector pug. The raster `boop-mark.png` is gone:
   * it could not theme, and the vector is legible at 29px.
   */
  workspace: {
    name: string;
    subtitle?: string;
    /** An interactive switcher, only when the caller has destinations to switch to. */
    switcher?: ReactNode;
  };
  /** Top-level nav. */
  primary: AppShellNavItem[];
  /** Sections under the "Workspace" header (Members, Settings, etc.). */
  sections?: AppShellSection[];
  /** Active nav key. */
  activeKey: string;
  /** Sidebar usage card (typically a Monthly Reviews widget). */
  usage?: {
    label: string;
    value: string;
    used: number; // 0–1
    detail: string;
    onClick?(): void;
  };
  /** User row at the bottom. */
  user?: {
    initials: string;
    name: string;
    subtitle?: string;
    onMore?(): void;
  };
  children: ReactNode;
};

const sidebar: CSSProperties = {
  width: "var(--boop-sidebar-width)",
  // minWidth is what actually pins the column open; width alone
  // would let the flex parent shrink it. Both read the same token
  // so the responsive layer collapses them together.
  minWidth: "var(--boop-sidebar-width)",
  maxWidth: "var(--boop-sidebar-width)",
  height: "100vh",
  display: "flex",
  flexDirection: "column",
  borderRight: "1px solid var(--boop-border)",
  background: "var(--boop-surface)",
  padding: "11px 10px 10px",
  position: "sticky",
  top: 0,
  overflowX: "hidden",
};

const navItem: CSSProperties = {
  width: "100%",
  height: 33,
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "0 10px",
  // A long tenant name or nav label must not set a min-content
  // floor on the sidebar and push the rail open at narrow widths.
  minWidth: 0,
  border: 0,
  borderRadius: "var(--boop-radius-sm)",
  fontSize: "var(--boop-font-size-md)",
  cursor: "pointer",
  textAlign: "left",
  fontFamily: "inherit",
};

const navItemActive: CSSProperties = {
  ...navItem,
};

// The nav item's colour lives in a class, not in `navItem`: an inline
// `color` and `background` beat `hover:` and the hover, focus and
// pressed states never painted (BOOP-495).
const navItemState =
  "transition-colors focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none";
const navItemIdle =
  "text-muted-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent/70";
// The current item carries its own 1px frame. It is a ring, not an
// inline box-shadow: an inline box-shadow replaces the focus ring's
// shadow entirely, so the active nav item had no visible focus
// indicator at all (BOOP-495).
const navItemCurrent = "bg-popover text-foreground ring-1 ring-input";

const navLabel: CSSProperties = {
  color: "var(--boop-fg-faint)",
  fontSize: "var(--boop-font-size-2xs)",
  fontWeight: 600,
  letterSpacing: "0.07em",
  textTransform: "uppercase",
  padding: "0 10px 7px",
};

function WorkspaceSwitcher({
  name,
  subtitle,
}: {
  name: string;
  subtitle?: string;
}): ReactNode {
  return (
    <button
      type="button"
      data-testid="boop-workspace-switcher"
      aria-label={`Workspace: ${name}`}
      style={{
        height: 48,
        padding: "0 8px",
        display: "flex",
        alignItems: "center",
        gap: 9,
        borderRadius: "var(--boop-radius)",
        border: 0,
        cursor: "pointer",
        textAlign: "left",
        fontFamily: "inherit",
        width: "100%",
      }}
      className="bg-transparent text-inherit transition-colors hover:bg-accent active:bg-accent/70 focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none"
    >
      <span
        style={{
          width: 29,
          height: 29,
          borderRadius: "var(--boop-radius)",
          overflow: "hidden",
          display: "grid",
          placeItems: "center",
          flexShrink: 0,
        }}
      >
        <BoopMascot variant="head" size={29} />
      </span>
      <span
        data-boop-rail-hide
        style={{
          display: "flex",
          flex: 1,
          minWidth: 0,
          flexDirection: "column",
          lineHeight: 1.25,
        }}
      >
        <strong
          style={{
            color: "var(--boop-fg)",
            fontSize: "var(--boop-font-size-md)",
            fontWeight: 590,
          }}
        >
          {name}
        </strong>
        {subtitle ? (
          <span
            style={{
              color: "var(--boop-fg-faint)",
              fontSize: "var(--boop-font-size-2xs)",
            }}
          >
            {subtitle}
          </span>
        ) : null}
      </span>
      <svg
        data-boop-rail-hide
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden
      >
        <path
          d="m9 18 6-6-6-6"
          stroke="var(--boop-fg-disabled)"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

function NavList({
  items,
  activeKey,
}: {
  items: AppShellNavItem[];
  activeKey: string;
}): ReactNode {
  return (
    <>
      {items.map((it) => {
        const active = it.key === activeKey;
        const content = (
          <>
            <span
              style={{
                color: active ? "var(--boop-fg-soft)" : "var(--boop-fg-faint)",
                display: "inline-flex",
              }}
            >
              {it.icon}
            </span>
            <span data-boop-rail-hide style={{ flex: 1, minWidth: 0 }}>
              {it.label}
            </span>
            {it.count != null ? (
              <span
                style={{
                  marginLeft: "auto",
                  padding: "1px 6px",
                  color: "var(--boop-fg-muted)",
                  background: "var(--boop-surface-3)",
                  borderRadius: "var(--boop-radius-sm)",
                  fontSize: "var(--boop-font-size-2xs)",
                }}
              >
                {it.count}
              </span>
            ) : null}
          </>
        );
        const shared = {
          "data-testid": `boop-nav-${it.key}`,
          // The label span carries data-boop-rail-hide, so at rail width
          // every nav item renders icon-only. The aria-label is the
          // name's owner: without it a rail-mode screen-reader pass
          // hears nothing but "(none)" for the whole nav.
          "aria-label": it.label,
          // A 33px row is right for a mouse and too small for a thumb.
          // The token layer grows [data-boop-touch] to 40px under
          // pointer:coarse; marking the row is what opts it in.
          "data-boop-touch": "",
          "aria-current": (active ? "page" : undefined) as "page" | undefined,
          className: `${navItemState} ${active ? navItemCurrent : navItemIdle}`,
          style: {
            ...(active ? navItemActive : navItem),
            textDecoration: "none",
          } as CSSProperties,
        };
        // With `href` the item renders as a real anchor — middle-click,
        // cmd-click, and the status-bar URL all work, and the shells
        // can layer SPA routing via onClick + preventDefault. Without
        // it, a plain button (onClick-only callers, e.g. tab switches
        // that never navigate).
        if (it.href) {
          return (
            <a key={it.key} href={it.href} onClick={it.onClick} {...shared}>
              {content}
            </a>
          );
        }
        return (
          <button key={it.key} type="button" onClick={it.onClick} {...shared}>
            {content}
          </button>
        );
      })}
    </>
  );
}

function UsageCard({
  label,
  value,
  used,
  detail,
  onClick,
}: NonNullable<AppShellProps["usage"]>): ReactNode {
  return (
    <div
      data-testid="boop-usage-card"
      data-boop-rail-hide
      style={{
        margin: "0 2px 11px",
        padding: "var(--boop-spacing-md)",
        background: "var(--boop-surface-2)",
        border: "1px solid var(--boop-border)",
        borderRadius: "var(--boop-radius-md)",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          fontSize: "var(--boop-font-size-2xs)",
          color: "var(--boop-fg-muted)",
        }}
      >
        <span>{label}</span>
        <strong
          style={{
            color: "var(--boop-fg-soft)",
            fontWeight: 500,
          }}
        >
          {value}
        </strong>
      </div>
      <div style={{ marginTop: 9 }}>
        <SpendingBar value={used} color="var(--boop-accent)" height={3} ariaLabel={label} />
      </div>
      <p
        style={{
          color: "var(--boop-fg-faint)",
          fontSize: "var(--boop-font-size-2xs)",
          margin: "7px 0 9px",
        }}
      >
        {detail}
      </p>
      {/* The link exists only when the caller wires it. It used to
          render a live button with no handler on every tenant page,
          which reads as a control and does nothing (BOOP-495). */}
      {onClick ? (
        <button
          type="button"
          onClick={onClick}
          className="inline-flex cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent p-0 text-[length:var(--boop-font-size-2xs)] text-accent-foreground transition-colors hover:underline focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none"
          style={{ fontFamily: "inherit" }}
        >
          View usage
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" aria-hidden>
            <path
              d="M5 12h14M14 7l5 5-5 5"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      ) : null}
    </div>
  );
}

function UserRow({
  initials,
  name,
  subtitle,
  onMore,
}: NonNullable<AppShellProps["user"]>): ReactNode {
  return (
    <div
      data-testid="boop-user-row"
      style={{
        height: 48,
        borderTop: "1px solid var(--boop-border)",
        display: "flex",
        alignItems: "center",
        gap: 9,
        padding: "10px 7px 0",
      }}
    >
      <Avatar initials={initials} size={25} tone="warm" />
      <div
        data-boop-rail-hide
        style={{
          display: "flex",
          minWidth: 0,
          flex: 1,
          flexDirection: "column",
        }}
      >
        <strong
          style={{
            color: "var(--boop-fg-soft)",
            fontSize: "var(--boop-font-size-2xs)",
            fontWeight: 500,
          }}
        >
          {name}
        </strong>
        {subtitle ? (
          <span
            style={{
              color: "var(--boop-fg-faint)",
              fontSize: "var(--boop-font-size-2xs)",
              whiteSpace: "nowrap",
              textOverflow: "ellipsis",
              overflow: "hidden",
            }}
          >
            {subtitle}
          </span>
        ) : null}
      </div>
      {onMore ? (
        <IconButton aria-label="More" onClick={onMore} size="sm">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="5" cy="12" r="1.4" />
            <circle cx="12" cy="12" r="1.4" />
            <circle cx="19" cy="12" r="1.4" />
          </svg>
        </IconButton>
      ) : null}
    </div>
  );
}

export function AppShell({
  workspace,
  primary,
  sections,
  activeKey,
  usage,
  user,
  children,
}: AppShellProps): ReactNode {
  return (
    <div
      data-boop-shell
      style={{
        minHeight: "100vh",
        display: "flex",
        background: "var(--boop-bg)",
      }}
    >
      <aside style={sidebar}>
        {workspace.switcher ?? (
          <WorkspaceSwitcher
            name={workspace.name}
            subtitle={workspace.subtitle}
          />
        )}
        <nav
          aria-label="Primary"
          data-boop-rail
          style={{
            marginTop: 16,
            display: "flex",
            flexDirection: "column",
            gap: 2,
          }}
        >
          <NavList items={primary} activeKey={activeKey} />
        </nav>
        {sections?.map((s, i) => (
          <div
            key={i}
            data-boop-rail
            style={{
              marginTop: 22,
              display: "flex",
              flexDirection: "column",
              gap: 2,
            }}
          >
            {s.label ? (
              <div data-boop-rail-hide style={navLabel}>
                {s.label}
              </div>
            ) : null}
            <NavList items={s.items} activeKey={activeKey} />
          </div>
        ))}
        <div style={{ flex: 1 }} />
        {usage ? (
          <UsageCard
            label={usage.label}
            value={usage.value}
            used={usage.used}
            detail={usage.detail}
            onClick={usage.onClick}
          />
        ) : null}
        {user ? (
          <UserRow
            initials={user.initials}
            name={user.name}
            subtitle={user.subtitle}
            onMore={user.onMore}
          />
        ) : null}
      </aside>
      <main
        style={{
          minWidth: 0,
          flex: 1,
          display: "flex",
          flexDirection: "column",
          position: "relative",
        }}
      >
        {children}
      </main>
    </div>
  );
}
