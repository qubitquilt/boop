"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@boop/ui";

const SETTINGS_NAV = [
  { href: "/settings", label: "Overview", exact: true },
  { href: "/settings/profiles", label: "Runner profiles" },
  { href: "/settings/feature-flags", label: "Feature flags" },
  { href: "/settings/admins", label: "Admins" },
  { href: "/settings/secret-rotation", label: "Secret rotation" },
  { href: "/settings/persona-preview", label: "Persona preview" },
  { href: "/settings/brand", label: "Brand kit" },
] as const;

export function AdminSettingsNav() {
  const pathname = usePathname() ?? "/settings";
  return (
    <nav
      aria-label="Platform settings sections"
      data-boop-tabs-scroll=""
      className="overflow-x-auto border-b border-border bg-background px-[var(--boop-gutter)] py-2.5"
    >
      <div className="mx-auto flex w-full max-w-[1200px] flex-nowrap items-center gap-1.5 sm:flex-wrap">
        {SETTINGS_NAV.map((item) => {
          const active =
            "exact" in item && item.exact
              ? pathname === item.href
              : pathname === item.href || pathname.startsWith(`${item.href}/`);
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              data-boop-touch=""
              className={cn(
                "shrink-0 rounded-sm border px-2.5 py-1 text-xs font-medium whitespace-nowrap no-underline transition-colors inline-flex items-center",
                active
                  ? "border-primary bg-accent text-accent-foreground"
                  : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              {item.label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
