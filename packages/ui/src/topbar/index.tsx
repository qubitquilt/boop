import type { ReactNode } from "react";
import { ChevronRightIcon, HelpCircleIcon, SearchIcon } from "lucide-react";
import { ThemeToggle } from "../theme-toggle";

/**
 * The 59px-tall topbar. Left: clickable breadcrumb trail + page title.
 * Right: single flex cluster holding actions, optional command-palette
 * trigger, optional help trigger, and the theme toggle.
 */
export type TopbarBreadcrumb = {
  label: string;
  href?: string;
};

export type TopbarProps = {
  /** Eyebrow text (lighter, on the left, e.g. "Reviews"). */
  eyebrow: string;
  /** The current page title (after the chevron). */
  title: string;
  /** Optional multi-step breadcrumb trail (overrides eyebrow/title rendering). */
  breadcrumbs?: TopbarBreadcrumb[];
  /** Right-side actions (search, GitHub button, primary CTA). */
  actions?: ReactNode;
  /** Optional handler to open the Command Palette (shows a compact ⌘K button). */
  onOpenCommandPalette?: () => void;
  /** Optional handler to open the contextual help drawer (shows a `?` button). */
  onOpenHelp?: () => void;
};

export function Topbar({
  eyebrow,
  title,
  breadcrumbs,
  actions,
  onOpenCommandPalette,
  onOpenHelp,
}: TopbarProps): ReactNode {
  const trail: TopbarBreadcrumb[] =
    breadcrumbs && breadcrumbs.length > 0
      ? breadcrumbs
      : [{ label: eyebrow }, { label: title }];

  return (
    <header
      data-testid="boop-topbar"
      className="flex items-center justify-between gap-4 border-b border-border bg-[var(--boop-surface-2)] px-[var(--boop-gutter)]"
      style={{
        height: "var(--boop-topbar-height)",
        minHeight: "var(--boop-topbar-height)",
      }}
    >
      <nav
        aria-label="Breadcrumb"
        className="flex min-w-0 items-center gap-1.5 overflow-hidden text-[length:var(--boop-font-size-sm)]"
      >
        {trail.map((crumb, index) => {
          const isLast = index === trail.length - 1;
          return (
            <span
              key={`${crumb.label}-${index}`}
              className="flex min-w-0 items-center gap-1.5"
              {...(!isLast ? { "data-boop-rail-hide": "" } : {})}
            >
              {index > 0 ? (
                <ChevronRightIcon
                  size={12}
                  aria-hidden
                  className="shrink-0 text-[var(--boop-fg-disabled)]"
                />
              ) : null}
              {isLast ? (
                <h1
                  data-boop-break
                  className="m-0 min-w-0 truncate text-[length:var(--boop-font-size-sm)] font-medium text-[var(--boop-fg-soft)]"
                >
                  {crumb.label}
                </h1>
              ) : crumb.href ? (
                <a
                  href={crumb.href}
                  className="shrink-0 rounded-sm text-muted-foreground no-underline transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                >
                  {crumb.label}
                </a>
              ) : (
                <span className="shrink-0 text-muted-foreground">
                  {crumb.label}
                </span>
              )}
            </span>
          );
        })}
      </nav>

      <div className="ml-auto flex shrink-0 items-center gap-2">
        {actions}
        {onOpenCommandPalette ? (
          <button
            type="button"
            onClick={onOpenCommandPalette}
            data-testid="boop-command-trigger"
            aria-label="Open command palette"
            className="inline-flex h-8 items-center gap-2 rounded-sm border border-border bg-muted/60 px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
          >
            <SearchIcon size={13} aria-hidden />
            <span data-boop-rail-hide className="hidden sm:inline">
              Search
            </span>
            <kbd
              data-boop-rail-hide
              className="hidden rounded-sm border border-border bg-card px-1 font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground sm:inline"
            >
              ⌘K
            </kbd>
          </button>
        ) : null}
        {onOpenHelp ? (
          <button
            type="button"
            onClick={onOpenHelp}
            data-testid="boop-help-trigger"
            aria-label="How Boop works"
            title="How Boop works"
            className="inline-flex size-8 items-center justify-center rounded-sm border border-border bg-muted/60 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
          >
            <HelpCircleIcon size={15} aria-hidden />
          </button>
        ) : null}
        <ThemeToggle />
      </div>
    </header>
  );
}
