"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { SearchIcon, XIcon } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { cn } from "../lib/utils";

/**
 * Keyboard-first Command Palette (Cmd+K / Ctrl+K) built on the shared
 * Dialog primitive. Supports live filtering, grouped sections, and
 * ArrowUp/ArrowDown/Enter selection with zero extra dependencies.
 */
export type CommandItem = {
  id: string;
  label: string;
  group: string;
  keywords?: string[];
  subtitle?: string;
  icon?: ReactNode;
  onSelect: () => void;
};

export type CommandPaletteProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: CommandItem[];
  placeholder?: string;
  emptyText?: string;
};

/**
 * Registers a global Cmd+K / Ctrl+K listener to toggle the palette.
 */
export function useCommandPaletteShortcut(onToggle: () => void): void {
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onToggle();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onToggle]);
}

export function CommandPalette({
  open,
  onOpenChange,
  items,
  placeholder = "Jump to a page or action…",
  emptyText = "No matching commands.",
}: CommandPaletteProps): ReactNode {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      if (item.label.toLowerCase().includes(q)) return true;
      if (item.group.toLowerCase().includes(q)) return true;
      if (item.subtitle?.toLowerCase().includes(q)) return true;
      return item.keywords?.some((kw) => kw.toLowerCase().includes(q)) ?? false;
    });
  }, [items, query]);

  const grouped = useMemo(() => {
    const map = new Map<string, { item: CommandItem; flatIndex: number }[]>();
    filtered.forEach((item, flatIndex) => {
      const bucket = map.get(item.group) ?? [];
      bucket.push({ item, flatIndex });
      map.set(item.group, bucket);
    });
    return [...map.entries()];
  }, [filtered]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  function selectItem(item: CommandItem | undefined) {
    if (!item) return;
    onOpenChange(false);
    item.onSelect();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="top-[12%] translate-y-0 gap-0 overflow-hidden bg-popover p-0 text-popover-foreground sm:top-[50%] sm:max-w-lg sm:-translate-y-1/2"
        data-testid="command-palette"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>Command palette</DialogTitle>
          <DialogDescription>
            Search and navigate across console destinations.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <SearchIcon size={16} className="shrink-0 text-muted-foreground" aria-hidden />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((prev) =>
                  filtered.length === 0 ? 0 : (prev + 1) % filtered.length,
                );
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((prev) =>
                  filtered.length === 0
                    ? 0
                    : (prev - 1 + filtered.length) % filtered.length,
                );
              } else if (e.key === "Enter") {
                e.preventDefault();
                selectItem(filtered[activeIndex]);
              }
            }}
            placeholder={placeholder}
            aria-label="Search commands"
            autoFocus
            className="h-8 w-full border-0 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          <kbd className="hidden rounded-sm border border-border bg-muted px-1.5 py-0.5 font-mono text-[length:var(--boop-font-size-2xs)] text-muted-foreground sm:inline">
            ESC
          </kbd>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            aria-label="Close command palette"
            data-boop-touch=""
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring sm:hidden"
          >
            <XIcon size={16} aria-hidden />
          </button>
        </div>
        <div
          role="listbox"
          aria-label="Commands"
          className="max-h-80 overflow-y-auto p-2"
        >
          {grouped.length === 0 ? (
            <p className="m-0 py-6 text-center text-sm text-muted-foreground">
              {emptyText}
            </p>
          ) : (
            grouped.map(([group, entries]) => (
              <div key={group} className="mb-2 last:mb-0">
                <div className="px-2 py-1 text-[length:var(--boop-font-size-2xs)] font-semibold uppercase tracking-[0.07em] text-muted-foreground">
                  {group}
                </div>
                {entries.map(({ item, flatIndex }) => {
                  const active = flatIndex === activeIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-boop-touch=""
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onClick={() => selectItem(item)}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-sm px-2.5 py-2 text-left text-sm transition-colors",
                        active
                          ? "bg-accent text-accent-foreground"
                          : "text-foreground hover:bg-accent hover:text-accent-foreground",
                      )}
                    >
                      {item.icon ? (
                        <span className="inline-flex shrink-0 text-muted-foreground">
                          {item.icon}
                        </span>
                      ) : null}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">
                          {item.label}
                        </span>
                        {item.subtitle ? (
                          <span className="block truncate text-xs text-muted-foreground">
                            {item.subtitle}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
