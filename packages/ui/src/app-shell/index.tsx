"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import { LogOutIcon, MenuIcon } from "lucide-react";

import { Avatar } from "../avatar";
import { BoopMascot } from "../brand/mascot";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../components/ui/tooltip";
import { IconButton } from "../icon-button";
import { PwaInstallBanner, PwaInstallCard } from "../pwa";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "../sheet";
import { SpendingBar } from "../spending-bar";

type AppShellDrawerContextValue = {
  openDrawer: () => void;
  drawerOpen: boolean;
};

const AppShellDrawerContext = createContext<AppShellDrawerContextValue | null>(
  null,
);

export function useAppShellDrawer(): AppShellDrawerContextValue | null {
  return useContext(AppShellDrawerContext);
}

/**
 * The 234px left sidebar + the main pane:
 *
 *  - workspace header/switcher at the top (pinned)
 *  - scrollable nav region (primary + labeled sections)
 *  - usage card + user row at the bottom (pinned)
 *
 * Below 900px, the rail collapses to 60px icon-only with tooltips and a
 * menu trigger that opens the full labeled navigation in a slide-over Sheet.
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
   * onClick for SPA routing.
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

export type AppShellMobileNav =
  | readonly [AppShellNavItem]
  | readonly [AppShellNavItem, AppShellNavItem]
  | readonly [AppShellNavItem, AppShellNavItem, AppShellNavItem]
  | readonly [AppShellNavItem, AppShellNavItem, AppShellNavItem, AppShellNavItem];

export type AppShellProps = {
  workspace: {
    name: string;
    subtitle?: string;
    /** An interactive switcher, only when the caller has destinations to switch to. */
    switcher?: ReactNode;
  };
  /** Top-level nav. */
  primary: AppShellNavItem[];
  /** Labeled sections under the primary nav. */
  sections?: AppShellSection[];
  /** 1 to 4 quick-access destinations shown in the phone bottom nav bar (defaults to the first 4 primary items). */
  mobileNav?: AppShellMobileNav;
  /** Enables the installable PWA banner/drawer card when set (e.g. "BoopPr"). */
  pwaAppName?: string;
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
    onSignOut?(): void;
  };
  children: ReactNode;
};

const sidebarStyle: CSSProperties = {
  width: "var(--boop-sidebar-width)",
  minWidth: "var(--boop-sidebar-width)",
  maxWidth: "var(--boop-sidebar-width)",
  height: "100dvh",
  display: "flex",
  flexDirection: "column",
  borderRight: "1px solid var(--boop-border)",
  background: "var(--boop-surface)",
  padding: "11px 10px 10px",
  position: "sticky",
  top: 0,
  overflow: "hidden",
};

const navItemBase: CSSProperties = {
  width: "100%",
  height: 33,
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "0 10px",
  minWidth: 0,
  border: 0,
  borderRadius: "var(--boop-radius-sm)",
  fontSize: "var(--boop-font-size-md)",
  cursor: "pointer",
  textAlign: "left",
  fontFamily: "inherit",
};

const navItemState =
  "transition-colors focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none";
const navItemIdle =
  "text-muted-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent/70";
const navItemCurrent = "bg-popover text-foreground ring-1 ring-input";

const navLabelStyle: CSSProperties = {
  color: "var(--boop-fg-faint)",
  fontSize: "var(--boop-font-size-2xs)",
  fontWeight: 600,
  letterSpacing: "0.07em",
  textTransform: "uppercase",
  padding: "0 10px 7px",
};

function WorkspaceIdentity({
  name,
  subtitle,
  compact = false,
}: {
  name: string;
  subtitle?: string;
  compact?: boolean;
}): ReactNode {
  return (
    <div
      data-testid="boop-workspace-switcher"
      aria-label={`Workspace: ${name}`}
      className="flex h-12 w-full items-center gap-2.5 rounded-md px-2 text-left"
    >
      <span className="grid size-[29px] shrink-0 place-items-center overflow-hidden rounded-sm">
        <BoopMascot variant="head" size={29} />
      </span>
      <span
        {...(!compact ? { "data-boop-rail-hide": "" } : {})}
        className="flex min-w-0 flex-1 flex-col leading-tight"
      >
        <strong className="truncate text-[length:var(--boop-font-size-md)] font-[590] text-foreground">
          {name}
        </strong>
        {subtitle ? (
          <span className="truncate text-[length:var(--boop-font-size-2xs)] text-[var(--boop-fg-faint)]">
            {subtitle}
          </span>
        ) : null}
      </span>
    </div>
  );
}

function NavList({
  items,
  activeKey,
  inDrawer = false,
  onNavigate,
}: {
  items: AppShellNavItem[];
  activeKey: string;
  inDrawer?: boolean;
  onNavigate?: () => void;
}): ReactNode {
  return (
    <>
      {items.map((it) => {
        const active = it.key === activeKey;
        const content = (
          <>
            <span
              className="inline-flex shrink-0"
              style={{
                color: active ? "var(--boop-fg-soft)" : "var(--boop-fg-faint)",
              }}
            >
              {it.icon}
            </span>
            <span
              {...(!inDrawer ? { "data-boop-rail-hide": "" } : {})}
              className="min-w-0 flex-1 truncate"
            >
              {it.label}
            </span>
            {it.count != null ? (
              <span
                {...(!inDrawer ? { "data-boop-rail-hide": "" } : {})}
                className="ml-auto rounded-sm bg-[var(--boop-surface-3)] px-1.5 py-px text-[length:var(--boop-font-size-2xs)] text-muted-foreground"
              >
                {it.count}
              </span>
            ) : null}
          </>
        );
        const handleClick = (event: MouseEvent<HTMLElement>) => {
          it.onClick?.(event);
          onNavigate?.();
        };
        const shared = {
          ...(inDrawer ? {} : { "data-testid": `boop-nav-${it.key}` }),
          "aria-label": it.label,
          "data-boop-touch": "",
          "aria-current": (active ? "page" : undefined) as "page" | undefined,
          className: `${navItemState} ${active ? navItemCurrent : navItemIdle}`,
          style: {
            ...navItemBase,
            height: inDrawer ? undefined : 33,
            minHeight: inDrawer ? 40 : undefined,
            textDecoration: "none",
          } as CSSProperties,
        };
        const element = it.href ? (
          <a key={it.key} href={it.href} onClick={handleClick} {...shared}>
            {content}
          </a>
        ) : (
          <button key={it.key} type="button" onClick={handleClick} {...shared}>
            {content}
          </button>
        );

        if (inDrawer) return element;

        return (
          <Tooltip key={it.key}>
            <TooltipTrigger asChild>{element}</TooltipTrigger>
            <TooltipContent side="right" sideOffset={8}>
              {it.label}
            </TooltipContent>
          </Tooltip>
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
  inDrawer = false,
}: NonNullable<AppShellProps["usage"]> & { inDrawer?: boolean }): ReactNode {
  return (
    <div
      {...(!inDrawer ? { "data-testid": "boop-usage-card", "data-boop-rail-hide": "" } : {})}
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
        <strong style={{ color: "var(--boop-fg-soft)", fontWeight: 500 }}>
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
      {onClick ? (
        <button
          type="button"
          onClick={onClick}
          className="inline-flex cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent p-0 text-[length:var(--boop-font-size-2xs)] text-link transition-colors hover:underline focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none"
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
  onSignOut,
  inDrawer = false,
}: NonNullable<AppShellProps["user"]> & { inDrawer?: boolean }): ReactNode {
  const rowContent = (
    <>
      <Avatar initials={initials} size={25} tone="warm" />
      <div
        {...(!inDrawer ? { "data-boop-rail-hide": "" } : {})}
        className="flex min-w-0 flex-1 flex-col text-left"
      >
        <strong className="truncate text-[length:var(--boop-font-size-2xs)] font-medium text-[var(--boop-fg-soft)]">
          {name}
        </strong>
        {subtitle ? (
          <span className="truncate text-[length:var(--boop-font-size-2xs)] text-[var(--boop-fg-faint)]">
            {subtitle}
          </span>
        ) : null}
      </div>
    </>
  );

  if (onSignOut) {
    return (
      <div
        {...(!inDrawer ? { "data-testid": "boop-user-row" } : {})}
        className="border-t border-border pt-2"
      >
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-testid={inDrawer ? undefined : "boop-user-menu-trigger"}
              aria-label={`Account menu for ${name}`}
              className="flex h-10 w-full items-center gap-2 rounded-sm px-1.5 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
            >
              {rowContent}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-52">
            <DropdownMenuLabel className="font-normal">
              <span className="block truncate text-sm font-medium text-foreground">
                {name}
              </span>
              {subtitle ? (
                <span className="block truncate text-xs text-muted-foreground">
                  {subtitle}
                </span>
              ) : null}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onSelect={onSignOut}
              data-testid="boop-sign-out"
            >
              <LogOutIcon size={14} aria-hidden />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  }

  return (
    <div
      {...(!inDrawer ? { "data-testid": "boop-user-row" } : {})}
      style={{
        height: 48,
        borderTop: "1px solid var(--boop-border)",
        display: "flex",
        alignItems: "center",
        gap: 9,
        padding: "10px 7px 0",
      }}
    >
      {rowContent}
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
  mobileNav,
  pwaAppName,
  activeKey,
  usage,
  user,
  children,
}: AppShellProps): ReactNode {
  const [drawerOpen, setDrawerOpen] = useState(false);

  const openDrawer = useCallback(() => setDrawerOpen(true), []);
  const drawerContext = useMemo(
    () => ({ openDrawer, drawerOpen }),
    [openDrawer, drawerOpen],
  );

  // Close the slide-over drawer automatically after switching workspaces.
  useEffect(() => {
    setDrawerOpen(false);
  }, [workspace.name]);

  const bottomItems =
    mobileNav && mobileNav.length > 0 ? mobileNav : primary.slice(0, 4);

  return (
    <AppShellDrawerContext.Provider value={drawerContext}>
    <TooltipProvider delayDuration={200}>
    <div
      data-boop-shell
      style={{
        minHeight: "100dvh",
        display: "flex",
        background: "var(--boop-bg)",
      }}
    >
      <aside style={sidebarStyle}>
        <div className="shrink-0">
          {workspace.switcher ?? (
            <WorkspaceIdentity
              name={workspace.name}
              subtitle={workspace.subtitle}
            />
          )}
          <div className="mt-2 hidden justify-center max-[900px]:flex max-[640px]:hidden">
            <button
              type="button"
              onClick={openDrawer}
              aria-label="Open navigation menu"
              data-testid="boop-mobile-menu-trigger"
              data-boop-touch=""
              className="inline-flex size-9 items-center justify-center rounded-sm border border-border bg-muted/60 text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
            >
              <MenuIcon size={16} aria-hidden />
            </button>
          </div>
        </div>

        <div className="mt-3 -mx-1.5 flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto px-1.5 py-1">
          <nav
            aria-label="Primary"
            data-boop-rail
            className="flex flex-col gap-0.5"
          >
            <NavList items={primary} activeKey={activeKey} />
          </nav>
          {sections?.map((s, i) => (
            <div
              key={i}
              data-boop-rail
              className="mt-5 flex flex-col gap-0.5"
            >
              {s.label ? (
                <div data-boop-rail-hide style={navLabelStyle}>
                  {s.label}
                </div>
              ) : null}
              <NavList items={s.items} activeKey={activeKey} />
            </div>
          ))}
        </div>

        <div className="mt-2 shrink-0">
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
              onSignOut={user.onSignOut}
            />
          ) : null}
        </div>
      </aside>

      <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
        <SheetContent
          side="left"
          className="flex flex-col gap-3 px-3 pt-[calc(0.75rem+env(safe-area-inset-top,0px))] pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>Navigation</SheetTitle>
            <SheetDescription>Browse console sections.</SheetDescription>
          </SheetHeader>
          <div className="shrink-0 pr-10">
            {workspace.switcher ?? (
              <WorkspaceIdentity
                name={workspace.name}
                subtitle={workspace.subtitle}
                compact
              />
            )}
          </div>
          <div className="-mx-1.5 flex min-h-0 flex-1 flex-col overflow-y-auto px-1.5 py-1">
            <nav aria-label="Mobile navigation" className="flex flex-col gap-0.5">
              <NavList
                items={primary}
                activeKey={activeKey}
                inDrawer
                onNavigate={() => setDrawerOpen(false)}
              />
            </nav>
            {sections?.map((s, i) => (
              <div key={i} className="mt-5 flex flex-col gap-0.5">
                {s.label ? <div style={navLabelStyle}>{s.label}</div> : null}
                <NavList
                  items={s.items}
                  activeKey={activeKey}
                  inDrawer
                  onNavigate={() => setDrawerOpen(false)}
                />
              </div>
            ))}
          </div>
          <div className="shrink-0">
            {pwaAppName ? <PwaInstallCard appName={pwaAppName} /> : null}
            {usage ? (
              <UsageCard
                label={usage.label}
                value={usage.value}
                used={usage.used}
                detail={usage.detail}
                onClick={
                  usage.onClick
                    ? () => {
                        setDrawerOpen(false);
                        usage.onClick?.();
                      }
                    : undefined
                }
                inDrawer
              />
            ) : null}
            {user ? (
              <UserRow
                initials={user.initials}
                name={user.name}
                subtitle={user.subtitle}
                onMore={user.onMore}
                onSignOut={user.onSignOut}
                inDrawer
              />
            ) : null}
          </div>
        </SheetContent>
      </Sheet>

      <main
        className="max-[640px]:pb-[calc(var(--boop-bottom-nav-height)+env(safe-area-inset-bottom,0px))]"
        style={{
          minWidth: 0,
          flex: 1,
          display: "flex",
          flexDirection: "column",
          position: "relative",
        }}
      >
        {pwaAppName ? <PwaInstallBanner appName={pwaAppName} /> : null}
        {children}
      </main>

      <nav
        aria-label="Mobile quick navigation"
        data-testid="boop-bottom-nav"
        className="fixed inset-x-0 bottom-0 z-40 hidden border-t border-border bg-[var(--boop-surface)]/95 backdrop-blur-md max-[640px]:grid"
        style={{
          gridTemplateColumns: `repeat(${bottomItems.length + 1}, minmax(0, 1fr))`,
          paddingBottom: "env(safe-area-inset-bottom, 0px)",
        }}
      >
        {bottomItems.map((it) => {
          const active = it.key === activeKey;
          const content = (
            <>
              {active ? (
                <span
                  aria-hidden
                  className="absolute inset-x-3 top-0 h-0.5 bg-primary"
                />
              ) : null}
              <span className="inline-flex shrink-0">{it.icon}</span>
              <span className="max-w-full truncate text-[length:var(--boop-font-size-2xs)] leading-none font-medium">
                {it.label}
              </span>
            </>
          );
          const shared = {
            "data-testid": `boop-bottom-nav-${it.key}`,
            "aria-label": it.label,
            "data-boop-touch": "",
            "aria-current": (active ? "page" : undefined) as "page" | undefined,
            className: `relative flex min-w-0 flex-col items-center justify-center gap-1 border-0 bg-transparent px-1 no-underline transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring ${
              active
                ? "text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`,
            style: { height: "var(--boop-bottom-nav-height)" } as CSSProperties,
          };
          return it.href ? (
            <a key={it.key} href={it.href} onClick={it.onClick} {...shared}>
              {content}
            </a>
          ) : (
            <button key={it.key} type="button" onClick={it.onClick} {...shared}>
              {content}
            </button>
          );
        })}
        <button
          type="button"
          onClick={openDrawer}
          data-testid="boop-bottom-nav-menu"
          aria-label="Open full navigation menu"
          data-boop-touch=""
          className="relative flex min-w-0 cursor-pointer flex-col items-center justify-center gap-1 border-0 bg-transparent px-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring"
          style={{ height: "var(--boop-bottom-nav-height)" }}
        >
          <MenuIcon size={16} aria-hidden />
          <span className="max-w-full truncate text-[length:var(--boop-font-size-2xs)] leading-none font-medium">
            Menu
          </span>
        </button>
      </nav>
    </div>
    </TooltipProvider>
    </AppShellDrawerContext.Provider>
  );
}
