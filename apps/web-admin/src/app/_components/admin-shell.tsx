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
  Building2Icon,
  ChartLineIcon,
  ClockIcon,
  CommandPalette,
  CpuIcon,
  CreditCardIcon,
  FlagIcon,
  HeartPulseIcon,
  HistoryIcon,
  HomeIcon,
  KeyRoundIcon,
  PaletteIcon,
  ScrollTextIcon,
  SettingsIcon,
  UserRoundIcon,
  useCommandPaletteShortcut,
  type CommandItem,
} from "@boop/ui";
import { AdminHelpDrawer } from "./admin-help-drawer";
import { VersionFooter } from "./version-footer";

type ShellControls = {
  openCommandPalette: () => void;
  openHelp: () => void;
};

const AdminShellControlsContext = createContext<ShellControls | null>(null);

export function useAdminShellControls(): ShellControls | null {
  return useContext(AdminShellControlsContext);
}

const PRIMARY = [
  { key: "home", label: "Overview", href: "/" },
  { key: "tenants", label: "Tenants", href: "/tenants" },
  { key: "queue", label: "Queue", href: "/queue" },
  { key: "runs", label: "Runs", href: "/runs" },
  { key: "system", label: "System", href: "/system" },
] as const;

type SectionItem = { key: string; label: string; href: string };
type SectionDef = { label: string; items: SectionItem[] };

const SECTIONS: SectionDef[] = [
  {
    label: "Analytics & Governance",
    items: [
      { key: "metrics", label: "Metrics", href: "/metrics" },
      { key: "retrospectives", label: "Retrospectives", href: "/retrospectives" },
      { key: "billing", label: "Billing", href: "/billing" },
      { key: "audit", label: "Audit", href: "/audit" },
    ],
  },
  {
    label: "Platform",
    items: [
      { key: "profiles", label: "Runner profiles", href: "/settings/profiles" },
      { key: "feature-flags", label: "Feature flags", href: "/settings/feature-flags" },
      { key: "settings", label: "Settings", href: "/settings" },
    ],
  },
];

const EXTRA_COMMANDS: SectionItem[] = [
  { key: "secret-rotation", label: "Secret rotation", href: "/settings/secret-rotation" },
  { key: "persona-preview", label: "Persona preview", href: "/settings/persona-preview" },
  { key: "brand", label: "Brand kit", href: "/settings/brand" },
  { key: "admins", label: "Platform admins", href: "/settings/admins" },
];

const NAV_ICONS: Record<string, typeof HomeIcon> = {
  home: HomeIcon,
  tenants: Building2Icon,
  runs: ActivityIcon,
  queue: ClockIcon,
  system: HeartPulseIcon,
  metrics: ChartLineIcon,
  audit: ScrollTextIcon,
  billing: CreditCardIcon,
  settings: SettingsIcon,
  profiles: CpuIcon,
  "feature-flags": FlagIcon,
  "secret-rotation": KeyRoundIcon,
  "persona-preview": UserRoundIcon,
  brand: PaletteIcon,
  retrospectives: HistoryIcon,
  admins: SettingsIcon,
};

function NavIcon({ name }: { name: string }): ReactNode {
  const Icon = NAV_ICONS[name] ?? SettingsIcon;
  return <Icon size={14} aria-hidden />;
}

function activeKeyFor(path: string): string {
  if (path === "/" || path === "") return "home";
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
  if (path.startsWith("/settings")) return "settings";
  return "home";
}

function spaNav(router: ReturnType<typeof useRouter>) {
  return (href: string) => (e: MouseEvent) => {
    e.preventDefault();
    router.push(href);
  };
}

export function AdminShell({ children }: { children: ReactNode }) {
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
  const navigate = spaNav(router);

  const handleSignOut = useCallback(async () => {
    try {
      await fetch("/auth/admin/logout", {
        method: "POST",
        credentials: "same-origin",
      });
    } catch {
      // Redirect regardless so the session leaves the console.
    }
    window.location.href = "/login";
  }, []);

  const items = PRIMARY.map((p) => ({
    key: p.key,
    label: p.label,
    href: p.href,
    icon: <NavIcon name={p.key} />,
    onClick: navigate(p.href),
  }));
  const sections = SECTIONS.map((s) => ({
    label: s.label,
    items: s.items.map((it) => ({
      key: it.key,
      label: it.label,
      href: it.href,
      icon: <NavIcon name={it.key} />,
      onClick: navigate(it.href),
    })),
  }));

  const commandItems = useMemo<CommandItem[]>(() => {
    const primaryCommands: CommandItem[] = PRIMARY.map((p) => ({
      id: `admin-${p.key}`,
      label: p.label,
      group: "Operations",
      icon: <NavIcon name={p.key} />,
      onSelect: () => router.push(p.href),
    }));
    const sectionCommands: CommandItem[] = SECTIONS.flatMap((s) =>
      s.items.map((it) => ({
        id: `admin-${it.key}`,
        label: it.label,
        group: s.label,
        icon: <NavIcon name={it.key} />,
        onSelect: () => router.push(it.href),
      })),
    );
    const extraCommands: CommandItem[] = EXTRA_COMMANDS.map((it) => ({
      id: `admin-${it.key}`,
      label: it.label,
      group: "Settings",
      icon: <NavIcon name={it.key} />,
      onSelect: () => router.push(it.href),
    }));
    return [...primaryCommands, ...sectionCommands, ...extraCommands];
  }, [router]);

  return (
    <AdminShellControlsContext.Provider value={controls}>
      <AppShell
        workspace={{
          name: "boop admin",
          subtitle: "Platform",
        }}
        primary={items}
        sections={sections}
        mobileNav={items.slice(0, 4)}
        pwaAppName="BoopPr Admin"
        activeKey={activeKey}
        user={{
          initials: "PA",
          name: "Platform admin",
          subtitle: "SSO",
          onSignOut: () => void handleSignOut(),
        }}
      >
        {children}
        <VersionFooter label="admin" />
      </AppShell>
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        items={commandItems}
        placeholder="Jump to a platform view…"
      />
      <AdminHelpDrawer open={helpOpen} onOpenChange={setHelpOpen} />
    </AdminShellControlsContext.Provider>
  );
}
