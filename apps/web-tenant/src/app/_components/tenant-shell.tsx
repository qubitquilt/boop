"use client";

import { usePathname, useRouter } from "next/navigation";
import {
  ActivityIcon,
  AppShell,
  ChartLineIcon,
  ContainerIcon,
  CreditCardIcon,
  CpuIcon,
  FileCode2Icon,
  FolderGit2Icon,
  GitPullRequestIcon,
  HomeIcon,
  KeyRoundIcon,
  ScrollTextIcon,
  SettingsIcon,
  SparklesIcon,
  UserRoundIcon,
  UsersIcon,
  WalletIcon,
} from "@boop/ui";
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

// The work queue comes before the history. A tenant opens the console
// to see what Boop found on a PR; the runs feed is the operator view.
const PRIMARY: NavLink[] = [
  { key: "home", label: "Home", href: "/home" },
  { key: "prs", label: "PRs", href: "/prs" },
  { key: "runs", label: "Runs", href: "/runs" },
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

// The icon set is lucide (the shadcn iconLibrary). The previous
// hand-drawn set had one fallback dot for every Workspace item, so the
// settings section was a column of identical bullets. Distinct icons
// and one library is the convention the rest of the registry already
// follows.
const NAV_ICONS: Record<string, typeof HomeIcon> = {
  home: HomeIcon,
  prs: GitPullRequestIcon,
  runs: ActivityIcon,
  reports: ChartLineIcon,
  billing: CreditCardIcon,
  persona: UserRoundIcon,
  models: CpuIcon,
  skills: SparklesIcon,
  budget: WalletIcon,
  runner: ContainerIcon,
  setup: FileCode2Icon,
  secrets: KeyRoundIcon,
  repos: FolderGit2Icon,
  members: UsersIcon,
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
