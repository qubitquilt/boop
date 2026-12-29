"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@boop/ui/lib/utils";

const GROUPS = [
  {
    label: "AI & Review",
    items: [
      ["providers", "Providers"],
      ["models", "Models"],
      ["persona", "Persona"],
      ["skills", "Skills"],
    ],
  },
  {
    label: "Orchestration & Execution",
    items: [
      ["runner", "Runners & routing"],
      ["repos", "Repositories"],
      ["setup", "Setup"],
      ["secrets", "Legacy secret"],
    ],
  },
  {
    label: "Workspace",
    items: [
      ["budget", "Budget"],
      ["members", "Members"],
    ],
  },
] as const;

export function SettingsSectionNav({ slug }: { slug: string }) {
  const pathname = usePathname() ?? "";
  const root = `/t/${encodeURIComponent(slug)}/settings`;
  if (pathname === root || pathname === `${root}/`) return null;

  return (
    <nav
      aria-label="Workspace settings sections"
      data-boop-tabs-scroll=""
      className="flex flex-nowrap items-center gap-x-5 gap-y-2 overflow-x-auto border-b border-border px-[var(--boop-gutter)] py-2.5 sm:flex-wrap"
    >
      {GROUPS.map((group) => (
        <div key={group.label} className="flex shrink-0 flex-nowrap items-center gap-1 sm:flex-wrap">
          <span className="mr-1 text-[length:var(--boop-font-size-2xs)] font-semibold uppercase tracking-[0.07em] whitespace-nowrap text-muted-foreground">
            {group.label}
          </span>
          {group.items.map(([key, label]) => {
            const href = `${root}/${key}`;
            const active = pathname === href;
            return (
              <Link
                key={key}
                href={href}
                aria-current={active ? "page" : undefined}
                data-boop-touch=""
                className={cn(
                  "inline-flex min-h-8 shrink-0 items-center rounded-sm px-2 text-sm whitespace-nowrap transition-colors",
                  active
                    ? "bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
                )}
              >
                {label}
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );
}
