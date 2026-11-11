"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@boop/ui/lib/utils";

const GROUPS = [
  {
    label: "Review behavior",
    items: [
      ["persona", "Persona"],
      ["models", "Models"],
      ["skills", "Skills"],
    ],
  },
  {
    label: "Execution",
    items: [
      ["runner", "Runner"],
      ["setup", "Setup"],
      ["providers", "Providers"],
      ["secrets", "Secrets"],
    ],
  },
  {
    label: "Workspace",
    items: [
      ["budget", "Budget"],
      ["repos", "Repositories"],
      ["members", "Members"],
      ["audit", "Audit log"],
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
      className="grid grid-cols-1 gap-3 border-b border-border px-[var(--boop-gutter)] pb-4 pt-2 sm:grid-cols-2 xl:grid-cols-3"
    >
      {GROUPS.map((group) => (
        <div key={group.label} className="flex min-w-0 flex-col gap-2">
          <h2 className="text-[length:var(--boop-font-size-2xs)] font-semibold uppercase tracking-[0.07em] text-muted-foreground">
            {group.label}
          </h2>
          <div className="flex flex-wrap gap-1">
            {group.items.map(([key, label]) => {
              const href =
                key === "audit"
                  ? `/t/${encodeURIComponent(slug)}/audit`
                  : `${root}/${key}`;
              const active = pathname === href;
              return (
                <Link
                  key={key}
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "inline-flex min-h-8 items-center rounded-sm px-2 text-sm transition-colors",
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
        </div>
      ))}
    </nav>
  );
}
