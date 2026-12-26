"use client";

import { usePathname, useRouter } from "next/navigation";
import {
  ActivityIcon,
  AppShell,
  ChartLineIcon,
  CircleDotIcon,
  CreditCardIcon,
  GitPullRequestIcon,
  HomeIcon,
  ScrollTextIcon,
  SettingsIcon,
  SparklesIcon,
} from "@boop/ui";
import type { MeTenantsResponse } from "@boop/api-client/tenant";
import type { MouseEvent, ReactNode } from "react";
import { WorkspaceSwitcher } from "./workspace-switcher";
import { VersionFooter } from "./version-footer";

/**
 * The tenant AppShell. The sidebar carries the primary work destinations
 * and a short workspace section. The active nav key is derived from
 * the current path so the sidebar stays in sync with the URL
 * without per-page wiring.
 *
 * The shell is reusable for both the /t/[slug] home segment
 * and the /t/[slug]/settings/* sub-segment: the
 * workspace name + user come from the parent layout, and
 * the activeKeyFor() helper handles both shapes.
 */

type NavLink = { key: string; label: string; href: string };

// The work queue comes before the history. A tenant opens the console
// to see what Boop found on a PR; the runs feed is the operator view.
const PRIMARY: NavLink[] = [
  { key: "home", label: "Overview", href: "/home" },
  { key: "goals", label: "Goals", href: "/goals" },
  { key: "tickets", label: "Tickets", href: "/tickets" },
  { key: "prs", label: "Pull requests", href: "/prs" },
  { key: "runs", label: "Runs", href: "/runs" },
  { key: "reports", label: "Reports", href: "/reports" },
  { key: "knowledge", label: "Knowledge", href: "/knowledge" },
  { key: "billing", label: "Billing", href: "/billing" },
];

type SectionItem = { key: string; label: string; href: string };
type Workspace = MeTenantsResponse["tenants"][number];

function activeKeyFor(path: string): string {
  if (path.endsWith("/home") || path.endsWith("/home/")) return "home";
  if (path.includes("/goals/")) return "goals";
  if (path.endsWith("/goals") || path.endsWith("/goals/")) return "goals";
  if (path.includes("/tickets/")) return "tickets";
  if (path.endsWith("/tickets") || path.endsWith("/tickets/")) return "tickets";
  if (path.includes("/runs/")) return "runs";
  if (path.endsWith("/runs") || path.endsWith("/runs/")) return "runs";
  // The PR detail path carries owner/repo/#N after /prs: the
  // endsWith("/prs") check missed it and the sidebar highlighted
  // "Home" while the reader was on a PR.
  if (path.includes("/prs/")) return "prs";
  if (path.endsWith("/prs") || path.endsWith("/prs/")) return "prs";
  if (path.endsWith("/reports") || path.endsWith("/reports/")) return "reports";
  if (path.endsWith("/billing") || path.endsWith("/billing/")) return "billing";
  if (path.includes("/settings")) return "settings";
  if (path.endsWith("/audit") || path.endsWith("/audit/")) return "audit";
  return "home";
}

// The icon set is lucide (the shadcn iconLibrary). The previous
// hand-drawn set had one fallback dot for every Workspace item, so the
// settings section was a column of identical bullets. Distinct icons
// and one library is the convention the rest of the registry already
// follows.
const NAV_ICONS: Record<string, typeof HomeIcon> = {
  home: HomeIcon,
  goals: SparklesIcon,
  tickets: CircleDotIcon,
  prs: GitPullRequestIcon,
  runs: ActivityIcon,
  reports: ChartLineIcon,
  billing: CreditCardIcon,
  audit: ScrollTextIcon,
  settings: SettingsIcon,
};

function NavIcon({ name }: { name: string }): ReactNode {
  const Icon = NAV_ICONS[name] ?? SettingsIcon;
  return <Icon size={14} aria-hidden />;
}

// AppShell renders href as a real anchor; onClick preventDefaults and
// hands the hop to the Next router so nav stays client-side. Without
// the href the item is a <button> and every click is a full document
// load, and cmd-click / middle-click open nothing. The admin shell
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

function buildSections(
  slug: string,
  router: ReturnType<typeof useRouter>,
  canManageWorkspace: boolean,
) {
  const base = `/t/${encodeURIComponent(slug)}`;
  const items: SectionItem[] = [
    ...(canManageWorkspace
      ? [{ key: "settings", label: "Settings", href: "/settings" }]
      : []),
    { key: "audit", label: "Audit log", href: "/audit" },
  ];
  return [
    {
      label: "Workspace",
      items: items.map((it) => ({
        key: it.key,
        label: it.label,
        href: `${base}${it.href}`,
        icon: <NavIcon name={it.key} />,
        onClick: spaNav(router, `${base}${it.href}`),
      })),
    },
  ];
}

export function TenantShell({
  slug,
  workspaceName,
  workspaceSubtitle,
  currentRole,
  workspaces,
  monthlyUsagePct,
  monthlyUsageDetail,
  user,
  children,
}: {
  slug: string;
  workspaceName: string;
  workspaceSubtitle?: string;
  currentRole: string;
  workspaces: Workspace[];
  monthlyUsagePct?: number;
  monthlyUsageDetail?: string;
  user?: { initials: string; name: string; subtitle?: string };
  children: ReactNode;
}) {
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const activeKey = activeKeyFor(pathname);
  const canManageWorkspace = currentRole === "admin";
  const items = buildItems(slug, router);
  const sections = buildSections(slug, router, canManageWorkspace);
  return (
    <AppShell
      workspace={{
        name: workspaceName,
        subtitle: workspaceSubtitle,
        switcher: (
          <WorkspaceSwitcher
            currentID={slug}
            currentName={workspaceName}
            currentRole={currentRole}
            workspaces={workspaces}
          />
        ),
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
      <VersionFooter label="tenant" />
    </AppShell>
  );
}
