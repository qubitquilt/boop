"use client";

import { usePathname, useRouter } from "next/navigation";
import { AppShell } from "@boop/ui";
import { VersionFooter } from "./version-footer";
import type { MouseEvent, ReactNode } from "react";

// The admin AppShell. Renders the 234px sidebar + the main pane.
// The active nav key is derived from the current path so the
// sidebar stays in sync with the URL without page-level wiring.
//
// The primary nav: Tenants, Metrics, Audit, Billing.
// The "Workspace" section: Settings, Feature flags, etc.

const PRIMARY = [
  { key: "tenants", label: "Tenants", href: "/tenants" },
  { key: "runs", label: "Runs", href: "/runs" },
  { key: "queue", label: "Queue", href: "/queue" },
  { key: "system", label: "System", href: "/system" },
  { key: "metrics", label: "Metrics", href: "/metrics" },
  { key: "audit", label: "Audit", href: "/audit" },
  { key: "billing", label: "Billing", href: "/billing" },
];

type SectionItem = { key: string; label: string; href: string };
type SectionDef = { label: string; items: SectionItem[] };

const SECTIONS: SectionDef[] = [
  {
    label: "Platform",
    items: [
      { key: "settings", label: "Settings", href: "/settings" },
      { key: "profiles", label: "Runner profiles", href: "/settings/profiles" },
      { key: "feature-flags", label: "Feature flags", href: "/settings/feature-flags" },
      { key: "secret-rotation", label: "Secret rotation", href: "/settings/secret-rotation" },
      { key: "persona-preview", label: "Persona preview", href: "/settings/persona-preview" },
      { key: "brand", label: "Brand kit", href: "/settings/brand" },
      { key: "retrospectives", label: "Retrospectives", href: "/retrospectives" },
    ],
  },
];

function activeKeyFor(path: string): string {
  if (path === "/" || path === "") return "tenants";
  if (path.startsWith("/tenants")) return "tenants";
  if (path.startsWith("/runs")) return "runs";
  if (path.startsWith("/queue")) return "queue";
  if (path.startsWith("/system")) return "system";
  if (path.startsWith("/metrics")) return "metrics";
  if (path.startsWith("/audit")) return "audit";
  if (path.startsWith("/billing")) return "billing";
  if (path.startsWith("/retrospectives")) return "retrospectives";
  if (path.startsWith("/settings/profiles")) return "profiles";
  if (path.startsWith("/settings/feature-flags")) return "feature-flags";
  if (path.startsWith("/settings/secret-rotation")) return "secret-rotation";
  if (path.startsWith("/settings/persona-preview")) return "persona-preview";
  if (path.startsWith("/settings/brand")) return "brand";
  if (path.startsWith("/settings")) return "settings";
  return "tenants";
}

function NavIcon({ name }: { name: "tenants" | "runs" | "queue" | "system" | "metrics" | "audit" | "billing" | "settings" | "profiles" | "feature-flags" | "secret-rotation" | "persona-preview" | "retrospectives" }): ReactNode {
  switch (name) {
    case "tenants":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M3 7h18M3 12h18M3 17h18" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case "runs":
      // A stack of run rows — the runs list is the
      // platform's per-run activity feed.
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M4 6h16M4 12h10M4 18h16" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case "queue":
      // An hourglass: the queue is what waits, distinct from the
      // runs feed's stack of rows.
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M6 3h12M6 21h12M7 3c0 4 5 5 5 9s-5 5-5 9M17 3c0 4-5 5-5 9s5 5 5 9" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "system":
      // A heart-rate pulse: the system page is the platform's
      // health at a glance.
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M3 12h4l2-6 4 12 2-6h6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "metrics":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M3 12h3l2.1-5 3.8 10 2.2-5H21" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "audit":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M4 5h16v14H4z" stroke="currentColor" strokeWidth="1.7" />
          <path d="M4 14h4l2 2h4l2-2h4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case "billing":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M12 2v20M17 6H9.5a2.5 2.5 0 0 0 0 5h5a2.5 2.5 0 0 1 0 5H7" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "settings":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.7" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.9l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.91-.34 1.7 1.7 0 0 0-1 1.55V21h-4v-.08a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.9.34l-.07.06-2.82-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3v-4h.08a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.9l-.06-.07 2.83-2.82.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3h4v.08a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.9-.34l.07-.06 2.82 2.83-.06.06A1.7 1.7 0 0 0 19.4 9a1.7 1.7 0 0 0 1.55 1H21v4h-.08a1.7 1.7 0 0 0-1.55 1Z" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
    case "profiles":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <rect x="4" y="4" width="16" height="16" rx="2" stroke="currentColor" strokeWidth="1.7" />
          <path d="M9 9h6v6H9z" stroke="currentColor" strokeWidth="1.7" />
        </svg>
      );
    case "feature-flags":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M4 21V4h13l-2 4 2 4H4" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
        </svg>
      );
    case "retrospectives":
      // A loop arrow: the retrospective is a background cycle over past runs.
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M3 12a9 9 0 1 0 3-6.7L3 8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M3 3v5h5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "secret-rotation":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M21 12a9 9 0 1 1-3-6.7L21 8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M21 3v5h-5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "persona-preview":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="8" r="4" stroke="currentColor" strokeWidth="1.7" />
          <path d="M4 21c1-4 4-6 8-6s7 2 8 6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
  }
}

// AppShell renders href as a real anchor; the onClick preventDefaults
// and hands the hop to the Next router so nav is client-side (no
// full reload). Middle-click / cmd-click still work — the browser
// does the whole document load on the new-tab path.
function spaNav(router: ReturnType<typeof useRouter>) {
  return (href: string) => (e: MouseEvent) => {
    e.preventDefault();
    router.push(href);
  };
}

export function AdminShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const activeKey = activeKeyFor(pathname);
  const navigate = spaNav(router);
  const items = PRIMARY.map((p) => ({
    key: p.key,
    label: p.label,
    href: p.href,
    icon: <NavIcon name={p.key as "tenants" | "runs" | "queue" | "system" | "metrics" | "audit" | "billing"} />,
    onClick: navigate(p.href),
  }));
  const sections = SECTIONS.map((s) => ({
    label: s.label,
    items: s.items.map((it) => ({
      key: it.key,
      label: it.label,
      href: it.href,
      icon: (
        <NavIcon
          name={
            it.key as
              | "settings"
              | "profiles"
              | "feature-flags"
              | "retrospectives"
              | "secret-rotation"
              | "persona-preview"
          }
        />
      ),
      onClick: navigate(it.href),
    })),
  }));

  return (
    <AppShell
      workspace={{
        name: "boop admin",
        subtitle: "Platform",
      }}
      primary={items}
      sections={sections}
      activeKey={activeKey}
      user={{
        initials: "PA",
        name: "Platform admin",
        subtitle: "SSO",
      }}
    >
      {children}
      <VersionFooter label="admin" />
    </AppShell>
  );
}
