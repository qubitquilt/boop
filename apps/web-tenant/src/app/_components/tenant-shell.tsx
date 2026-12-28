"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  ActivityIcon,
  AppShell,
  BookOpenIcon,
  ChartLineIcon,
  CircleDotIcon,
  CommandPalette,
  CreditCardIcon,
  GitPullRequestIcon,
  HelpCircleIcon,
  HomeIcon,
  ScrollTextIcon,
  SettingsIcon,
  SparklesIcon,
  useCommandPaletteShortcut,
  type AppShellMobileNav,
  type CommandItem,
} from "@boop/ui";
import type { MeTenantsResponse } from "@boop/api-client/tenant";
import { HelpDrawer } from "./help-drawer";
import { WorkspaceSwitcher } from "./workspace-switcher";
import { VersionFooter } from "./version-footer";

type ShellControls = {
  openCommandPalette: () => void;
  openHelp: () => void;
};

const TenantShellControlsContext = createContext<ShellControls | null>(null);

export function useTenantShellControls(): ShellControls | null {
  return useContext(TenantShellControlsContext);
}

type NavLink = { key: string; label: string; href: string };

const PRIMARY: NavLink[] = [{ key: "home", label: "Overview", href: "/home" }];

const BUILD_ITEMS: NavLink[] = [
  { key: "goals", label: "Goals & Plans", href: "/goals" },
  { key: "tickets", label: "Tickets", href: "/tickets" },
  { key: "knowledge", label: "Knowledge", href: "/knowledge" },
];

const REVIEW_ITEMS: NavLink[] = [
  { key: "prs", label: "Pull requests", href: "/prs" },
  { key: "runs", label: "Runs", href: "/runs" },
];

const INSIGHTS_ITEMS: NavLink[] = [
  { key: "reports", label: "Reports", href: "/reports" },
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
  if (path.includes("/prs/")) return "prs";
  if (path.endsWith("/prs") || path.endsWith("/prs/")) return "prs";
  if (path.includes("/knowledge")) return "knowledge";
  if (path.endsWith("/reports") || path.endsWith("/reports/")) return "reports";
  if (path.endsWith("/billing") || path.endsWith("/billing/")) return "billing";
  if (path.includes("/settings")) return "settings";
  if (path.endsWith("/audit") || path.endsWith("/audit/")) return "audit";
  return "home";
}

const NAV_ICONS: Record<string, typeof HomeIcon> = {
  home: HomeIcon,
  goals: SparklesIcon,
  tickets: CircleDotIcon,
  prs: GitPullRequestIcon,
  runs: ActivityIcon,
  reports: ChartLineIcon,
  knowledge: BookOpenIcon,
  billing: CreditCardIcon,
  audit: ScrollTextIcon,
  settings: SettingsIcon,
};

function NavIcon({ name }: { name: string }): ReactNode {
  const Icon = NAV_ICONS[name] ?? SettingsIcon;
  return <Icon size={14} aria-hidden />;
}

function spaNav(router: ReturnType<typeof useRouter>, href: string) {
  return (e: MouseEvent) => {
    e.preventDefault();
    router.push(href);
  };
}

function mapNavLink(
  link: NavLink,
  base: string,
  router: ReturnType<typeof useRouter>,
) {
  return {
    key: link.key,
    label: link.label,
    href: `${base}${link.href}`,
    icon: <NavIcon name={link.key} />,
    onClick: spaNav(router, `${base}${link.href}`),
  };
}

function mapNavLinks(
  links: NavLink[],
  base: string,
  router: ReturnType<typeof useRouter>,
) {
  return links.map((p) => mapNavLink(p, base, router));
}

const SETTINGS_QUICK_JUMPS: {
  id: string;
  label: string;
  href: string;
  keywords: string[];
}[] = [
  { id: "settings-index", label: "Settings overview", href: "/settings", keywords: ["config"] },
  { id: "settings-providers", label: "Providers & keys", href: "/settings/providers", keywords: ["byok", "openrouter", "opencode", "llm"] },
  { id: "settings-models", label: "Stage models", href: "/settings/models", keywords: ["stage", "temperature", "tokens"] },
  { id: "settings-persona", label: "Voice & persona", href: "/settings/persona", keywords: ["voice", "tone"] },
  { id: "settings-skills", label: "Skills & lenses", href: "/settings/skills", keywords: ["lens", "packet"] },
  { id: "settings-runner", label: "Runners & routing", href: "/settings/runner", keywords: ["routing", "events", "image", "resources"] },
  { id: "settings-setup", label: "Setup manifest", href: "/settings/setup", keywords: ["yaml", "setup.yaml"] },
  { id: "settings-secrets", label: "Legacy OpenRouter secret", href: "/settings/secrets", keywords: ["key", "byok"] },
  { id: "settings-budget", label: "Budget", href: "/settings/budget", keywords: ["cap", "spend", "cost"] },
  { id: "settings-repos", label: "Repositories", href: "/settings/repos", keywords: ["github", "sync"] },
  { id: "settings-members", label: "Members", href: "/settings/members", keywords: ["invite", "rbac", "roles"] },
];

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
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  const togglePalette = useCallback(() => setPaletteOpen((v) => !v), []);
  useCommandPaletteShortcut(togglePalette);

  const openCommandPalette = useCallback(() => setPaletteOpen(true), []);
  const openHelp = useCallback(() => setHelpOpen(true), []);
  const controls = useMemo(
    () => ({ openCommandPalette, openHelp }),
    [openCommandPalette, openHelp],
  );

  const activeKey = activeKeyFor(pathname);
  const canManageWorkspace = currentRole === "admin";
  const base = `/t/${encodeURIComponent(slug)}`;

  const items = mapNavLinks(PRIMARY, base, router);
  const mobileNav: AppShellMobileNav = [
    mapNavLink({ key: "home", label: "Overview", href: "/home" }, base, router),
    mapNavLink({ key: "prs", label: "PRs", href: "/prs" }, base, router),
    mapNavLink({ key: "runs", label: "Runs", href: "/runs" }, base, router),
    mapNavLink({ key: "tickets", label: "Tickets", href: "/tickets" }, base, router),
  ];
  const workspaceItems: SectionItem[] = [
    ...(canManageWorkspace
      ? [{ key: "settings", label: "Settings", href: "/settings" }]
      : []),
    { key: "audit", label: "Audit log", href: "/audit" },
  ];
  const sections = [
    { label: "Build", items: mapNavLinks(BUILD_ITEMS, base, router) },
    { label: "Review", items: mapNavLinks(REVIEW_ITEMS, base, router) },
    { label: "Insights", items: mapNavLinks(INSIGHTS_ITEMS, base, router) },
    { label: "Workspace", items: mapNavLinks(workspaceItems, base, router) },
  ];

  const handleSignOut = useCallback(async () => {
    try {
      await fetch("/auth/logout", {
        method: "POST",
        credentials: "same-origin",
      });
    } catch {
      // Navigate to /login regardless so the user leaves the console.
    }
    window.location.href = "/login";
  }, []);

  const commandItems = useMemo<CommandItem[]>(() => {
    const allNav = [
      ...PRIMARY.map((p) => ({ ...p, group: "Home" })),
      ...BUILD_ITEMS.map((p) => ({ ...p, group: "Build" })),
      ...REVIEW_ITEMS.map((p) => ({ ...p, group: "Review" })),
      ...INSIGHTS_ITEMS.map((p) => ({ ...p, group: "Insights" })),
      { key: "audit", label: "Audit log", href: "/audit", group: "Workspace" },
    ];
    const navCommands: CommandItem[] = allNav.map((p) => ({
      id: `nav-${p.key}`,
      label: p.label,
      group: p.group,
      icon: <NavIcon name={p.key} />,
      onSelect: () => router.push(`${base}${p.href}`),
    }));
    const helpCommands: CommandItem[] = [
      {
        id: "help-guide",
        label: "How Boop works",
        group: "Help",
        keywords: ["guide", "docs", "knowledge", "plan", "tickets", "onboarding"],
        icon: <HelpCircleIcon size={14} aria-hidden />,
        onSelect: () => setHelpOpen(true),
      },
    ];
    const settingsCommands: CommandItem[] = canManageWorkspace
      ? SETTINGS_QUICK_JUMPS.map((s) => ({
          id: s.id,
          label: s.label,
          group: "Settings",
          keywords: s.keywords,
          icon: <SettingsIcon size={14} aria-hidden />,
          onSelect: () => router.push(`${base}${s.href}`),
        }))
      : [];
    return [...navCommands, ...helpCommands, ...settingsCommands];
  }, [base, canManageWorkspace, router]);

  return (
    <TenantShellControlsContext.Provider value={controls}>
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
        mobileNav={mobileNav}
        pwaAppName="BoopPr"
        activeKey={activeKey}
        usage={
          monthlyUsagePct != null && monthlyUsageDetail
            ? {
                label: "Monthly budget",
                value: `${Math.round(monthlyUsagePct * 100)}%`,
                used: monthlyUsagePct,
                detail: monthlyUsageDetail,
                onClick: () => router.push(`${base}/billing`),
              }
            : undefined
        }
        user={
          user
            ? {
                ...user,
                onSignOut: () => void handleSignOut(),
              }
            : undefined
        }
      >
        {children}
        <VersionFooter label="tenant" />
      </AppShell>
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        items={commandItems}
        placeholder="Jump to a page, guide, or setting…"
      />
      <HelpDrawer slug={slug} open={helpOpen} onOpenChange={setHelpOpen} />
    </TenantShellControlsContext.Provider>
  );
}
