"use client";

import { usePathname, useRouter } from "next/navigation";
import { AppShell } from "@boop/ui";
import type { MouseEvent, ReactNode } from "react";

/**
 * The tenant AppShell. The 234px sidebar carries the primary
 * nav (Home / Runs / PRs / Reports / Billing / Settings) plus
 * the workspace switcher pinned to the top and the user row
 * pinned to the bottom. The active nav key is derived from
 * the current path so the sidebar stays in sync with the URL
 * without per-page wiring.
 *
 * The shell is reusable for both the /t/[slug] home segment
 * and the /t/[slug]/settings/* sub-segment — the
 * workspace name + user come from the parent layout, and
 * the activeKeyFor() helper handles both shapes.
 */

type NavLink = { key: string; label: string; href: string };

const PRIMARY: NavLink[] = [
  { key: "home", label: "Home", href: "/home" },
  { key: "runs", label: "Runs", href: "/runs" },
  { key: "prs", label: "PRs", href: "/prs" },
  { key: "reports", label: "Reports", href: "/reports" },
  { key: "billing", label: "Billing", href: "/billing" },
];

type SectionItem = { key: string; label: string; href: string };
type SectionDef = { label: string; items: SectionItem[] };

const SECTIONS: SectionDef[] = [
  {
    label: "Workspace",
    items: [
      { key: "persona", label: "Persona", href: "/settings/persona" },
      { key: "models", label: "Models", href: "/settings/models" },
      { key: "skills", label: "Skills", href: "/settings/skills" },
      { key: "budget", label: "Budget", href: "/settings/budget" },
      { key: "runner", label: "Runner", href: "/settings/runner" },
      { key: "setup", label: "Setup", href: "/settings/setup" },
      { key: "secrets", label: "Secrets", href: "/settings/secrets" },
      { key: "repos", label: "Repos", href: "/settings/repos" },
      { key: "members", label: "Members", href: "/settings/members" },
      { key: "audit", label: "Audit", href: "/audit" },
    ],
  },
];

function activeKeyFor(path: string): string {
  if (path.endsWith("/home") || path.endsWith("/home/")) return "home";
  if (path.includes("/runs/")) return "runs";
  if (path.endsWith("/runs") || path.endsWith("/runs/")) return "runs";
  // The PR detail path carries owner/repo/#N after /prs — the
  // endsWith("/prs") check missed it and the sidebar highlighted
  // "Home" while the reader was on a PR.
  if (path.includes("/prs/")) return "prs";
  if (path.endsWith("/prs") || path.endsWith("/prs/")) return "prs";
  if (path.endsWith("/reports") || path.endsWith("/reports/")) return "reports";
  if (path.endsWith("/billing") || path.endsWith("/billing/")) return "billing";
  if (path.includes("/settings/")) {
    const tail = path.split("/settings/")[1]?.split("/")[0] ?? "";
    return tail || "settings";
  }
  if (path.endsWith("/audit") || path.endsWith("/audit/")) return "audit";
  return "home";
}

function NavIcon({ name }: { name: string }): ReactNode {
  switch (name) {
    case "home":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="m3 11 9-7 9 7v9a2 2 0 0 1-2 2h-4v-7h-6v7H5a2 2 0 0 1-2-2v-9Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
        </svg>
      );
    case "runs":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M3 12h3l2.1-5 3.8 10 2.2-5H21" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "prs":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <circle cx="6" cy="5" r="2" stroke="currentColor" strokeWidth="1.7" />
          <circle cx="18" cy="6" r="2" stroke="currentColor" strokeWidth="1.7" />
          <circle cx="6" cy="19" r="2" stroke="currentColor" strokeWidth="1.7" />
          <path d="M6 7v10M8 7c5 0 4 7 8 7h2M18 8v6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case "reports":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M3 3v18h18M7 16l4-6 4 3 5-7" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "billing":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M12 2v20M17 6H9.5a2.5 2.5 0 0 0 0 5h5a2.5 2.5 0 0 1 0 5H7" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "audit":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M4 5h16v14H4z" stroke="currentColor" strokeWidth="1.7" />
          <path d="M4 14h4l2 2h4l2-2h4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case "settings":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.7" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.9l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.91-.34 1.7 1.7 0 0 0-1 1.55V21h-4v-.08a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.9.34l-.07.06-2.82-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3v-4h.08a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.9l-.06-.07 2.83-2.82.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3h4v.08a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.9-.34l.07-.06 2.82 2.83-.06.06A1.7 1.7 0 0 0 19.4 9a1.7 1.7 0 0 0 1.55 1H21v4h-.08a1.7 1.7 0 0 0-1.55 1Z" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
    default:
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="2" fill="currentColor" />
        </svg>
      );
  }
}

// AppShell renders href as a real anchor; onClick preventDefaults and
// hands the hop to the Next router so nav stays client-side. Without
// the href the item is a <button> and every click is a full document
// load — and cmd-click / middle-click open nothing. The admin shell
// does this; the tenant shell did not, until now.
function spaNav(router: ReturnType<typeof useRouter>, href: string) {
  return (e: MouseEvent) => {
    e.preventDefault();
    router.push(href);
  };
}

function buildItems(slug: string, router: ReturnType<typeof useRouter>) {
  const base = `/t/${encodeURIComponent(slug)}`;
  return PRIMARY.map((p) => ({
    key: p.key,
    label: p.label,
    href: `${base}${p.href}`,
    icon: <NavIcon name={p.key} />,
    onClick: spaNav(router, `${base}${p.href}`),
  }));
}

function buildSections(slug: string, router: ReturnType<typeof useRouter>) {
  const base = `/t/${encodeURIComponent(slug)}`;
  return SECTIONS.map((s) => ({
    label: s.label,
    items: s.items.map((it) => ({
      key: it.key,
      label: it.label,
      href: `${base}${it.href}`,
      icon: <NavIcon name={it.key} />,
      onClick: spaNav(router, `${base}${it.href}`),
    })),
  }));
}

export function TenantShell({
  slug,
  workspaceName,
  workspaceSubtitle,
  monthlyUsagePct,
  monthlyUsageDetail,
  user,
  children,
}: {
  slug: string;
  workspaceName: string;
  workspaceSubtitle?: string;
  monthlyUsagePct?: number;
  monthlyUsageDetail?: string;
  user?: { initials: string; name: string; subtitle?: string };
  children: ReactNode;
}) {
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const activeKey = activeKeyFor(pathname);
  const items = buildItems(slug, router);
  const sections = buildSections(slug, router);
  return (
    <AppShell
      workspace={{
        name: workspaceName,
        subtitle: workspaceSubtitle,
      }}
      primary={items}
      sections={sections}
      activeKey={activeKey}
      usage={
        monthlyUsagePct != null && monthlyUsageDetail
          ? {
              label: "Monthly reviews",
              value: `${Math.round(monthlyUsagePct * 100)}%`,
              used: monthlyUsagePct,
              detail: monthlyUsageDetail,
            }
          : undefined
      }
      user={user}
    >
      {children}
    </AppShell>
  );
}
