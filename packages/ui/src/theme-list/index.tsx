"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArchiveIcon, CheckIcon, PencilLineIcon } from "lucide-react";

import { cn } from "../lib/utils";
import { Button } from "../button";
import { Input } from "../input";

/**
 * The theme list (BOOP-553).
 *
 * A theme is a product area. The foreman proposes one and the tenant
 * confirms it, or the tenant writes one outright.
 *
 * The proposals live in a band at the top, above the confirmed list,
 * because a proposal is waiting for the tenant and a confirmed theme
 * is not. The band announces a proposal that arrives while the tenant
 * is looking at the page, and stays quiet when nothing arrives.
 */

/** One theme, as the list renders it. */
export type ThemeSummary = {
  id: string;
  title: string;
  description?: string;
  state: "proposed" | "confirmed" | "archived";
  entry_count: number;
  updated_at: string;
};

/**
 * The change time, as a date.
 *
 * The date is formatted in UTC on purpose: a locale-formatted date
 * differs between the server and the browser, and the difference is a
 * hydration mismatch.
 */
export function formatThemeChangedAt(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toISOString().slice(0, 10);
}

/**
 * The entry count, as words.
 *
 * "no entries" reads better than "0 entries" in a list where most
 * themes are new.
 */
export function formatThemeEntryCount(count: number): string {
  if (count === 0) return "no entries";
  if (count === 1) return "1 entry";
  return `${count} entries`;
}

/**
 * The theme list.
 *
 * The actions are the caller's: the component renders the band and
 * the list and calls back. The band owns the rename field, because a
 * rename and a confirm are one move from the tenant's side.
 */
export function ThemeList({
  themes,
  onConfirm,
  onRenameAndConfirm,
  onArchive,
  themeHref,
  className,
}: {
  themes: ThemeSummary[];
  onConfirm?: (themeId: string) => void;
  onRenameAndConfirm?: (themeId: string, title: string) => void;
  onArchive?: (themeId: string) => void;
  /** When set, each confirmed theme's title links to its detail page. */
  themeHref?: (themeId: string) => string;
  className?: string;
}) {
  const proposals = useMemo(
    () => themes.filter((theme) => theme.state === "proposed"),
    [themes],
  );
  const confirmed = useMemo(
    () => themes.filter((theme) => theme.state === "confirmed"),
    [themes],
  );
  const archived = useMemo(
    () => themes.filter((theme) => theme.state === "archived"),
    [themes],
  );

  // The announcement.
  //
  // A proposal that arrives while the tenant is looking at the page
  // is announced; the page opening is not an arrival. The first
  // render therefore records the proposals it sees and says nothing,
  // and a later render announces only what is new.
  const seen = useRef<string[] | null>(null);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    const ids = proposals.map((theme) => theme.id);
    const previous = seen.current;
    seen.current = ids;
    if (previous === null) return;
    const fresh = ids.filter((id) => !previous.includes(id));
    if (fresh.length === 0) return;
    const titles = fresh
      .map((id) => proposals.find((theme) => theme.id === id)?.title)
      .filter((title): title is string => Boolean(title));
    setAnnouncement(
      titles.length === 1
        ? `New theme proposal: ${titles[0]}`
        : `${titles.length} new theme proposals`,
    );
  }, [proposals]);

  return (
    <div className={cn("flex flex-col gap-6", className)}>
      <div aria-live="polite" className="sr-only">
        {announcement}
      </div>

      {proposals.length > 0 ? (
        <section
          data-testid="theme-proposals"
          aria-labelledby="theme-proposals-heading"
          className="flex flex-col gap-3 rounded-sm border border-border bg-card p-4"
        >
          <h2 id="theme-proposals-heading" className="m-0 text-sm font-medium text-foreground">
            Needs confirmation
          </h2>
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {proposals.map((theme) => (
              <ThemeProposal
                key={theme.id}
                theme={theme}
                onConfirm={onConfirm}
                onRenameAndConfirm={onRenameAndConfirm}
              />
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby="theme-list-heading" className="flex flex-col gap-3">
        <h2 id="theme-list-heading" className="m-0 text-sm font-medium text-foreground">
          Themes
        </h2>
        {confirmed.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground" data-testid="theme-list-empty">
            No themes yet. A theme is a product area: the foreman proposes one and
            you confirm it, or you write one yourself.
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="theme-list">
            {confirmed.map((theme) => (
              <li
                key={theme.id}
                data-testid={`theme-${theme.id}`}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border pb-2 last:border-b-0 last:pb-0"
              >
                <span className="flex min-w-0 flex-col gap-1">
                  {themeHref ? (
                    <a
                      href={themeHref(theme.id)}
                      data-testid={`theme-link-${theme.id}`}
                      className="break-words text-sm font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
                    >
                      {theme.title}
                    </a>
                  ) : (
                    <span className="text-sm text-foreground">{theme.title}</span>
                  )}
                  {theme.description ? (
                    <span className="text-xs text-muted-foreground">{theme.description}</span>
                  ) : null}
                </span>
                <span className="flex items-baseline gap-3 text-xs text-muted-foreground">
                  <span>{formatThemeEntryCount(theme.entry_count)}</span>
                  <span>changed {formatThemeChangedAt(theme.updated_at)}</span>
                  {onArchive ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onArchive(theme.id)}
                      aria-label={`Archive ${theme.title}`}
                    >
                      <ArchiveIcon aria-hidden className="size-3.5" />
                      Archive
                    </Button>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {archived.length > 0 ? (
        <section aria-labelledby="theme-archived-heading" className="flex flex-col gap-2">
          <h2 id="theme-archived-heading" className="m-0 text-sm font-medium text-muted-foreground">
            Archived
          </h2>
          <ul className="m-0 flex list-none flex-col gap-1 p-0" data-testid="theme-archived-list">
            {archived.map((theme) => (
              <li
                key={theme.id}
                className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground"
              >
                <span>{theme.title}</span>
                <span>{formatThemeEntryCount(theme.entry_count)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/**
 * One proposal, with the two moves the band offers.
 *
 * "Confirm" takes the proposed name. "Rename and confirm" takes the
 * name in the field, which starts as the proposed one so the tenant
 * edits rather than types.
 */
function ThemeProposal({
  theme,
  onConfirm,
  onRenameAndConfirm,
}: {
  theme: ThemeSummary;
  onConfirm?: (themeId: string) => void;
  onRenameAndConfirm?: (themeId: string, title: string) => void;
}) {
  const [title, setTitle] = useState(theme.title);
  return (
    <li
      data-testid={`theme-proposal-${theme.id}`}
      className="flex flex-col gap-2 border-b border-border pb-3 last:border-b-0 last:pb-0"
    >
      <span className="flex flex-col gap-1">
        <span className="text-sm text-foreground">{theme.title}</span>
        {theme.description ? (
          <span className="text-xs text-muted-foreground">{theme.description}</span>
        ) : null}
      </span>
      <span className="flex flex-wrap items-center gap-2">
        <Input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          aria-label={`New name for ${theme.title}`}
          className="h-8 w-full max-w-xs"
        />
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onRenameAndConfirm?.(theme.id, title.trim() || theme.title)}
          aria-label={`Rename and confirm ${theme.title}`}
        >
          <PencilLineIcon aria-hidden className="size-3.5" />
          Rename and confirm
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={() => onConfirm?.(theme.id)}
          aria-label={`Confirm ${theme.title}`}
        >
          <CheckIcon aria-hidden className="size-3.5" />
          Confirm
        </Button>
      </span>
    </li>
  );
}
