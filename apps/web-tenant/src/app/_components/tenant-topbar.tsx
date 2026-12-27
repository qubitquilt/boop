"use client";

import { usePathname } from "next/navigation";
import { Topbar, type TopbarBreadcrumb } from "@boop/ui";
import type { ReactNode } from "react";
import { tenantMetaFor } from "@/lib/page-meta";
import { useTenantShellControls } from "./tenant-shell";

const EYEBROW_HREFS: Record<string, string> = {
  Goals: "/goals",
  Tickets: "/tickets",
  Runs: "/runs",
  "Pull requests": "/prs",
  Settings: "/settings",
};

export function TenantTopbar({ children }: { children?: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const controls = useTenantShellControls();
  const { eyebrow, title } = tenantMetaFor(pathname);
  const parts = pathname.split("/");
  const slug = parts[2] ?? "";
  const parentPath = slug ? EYEBROW_HREFS[eyebrow] : undefined;
  const breadcrumbs: TopbarBreadcrumb[] = [
    {
      label: eyebrow,
      href:
        parentPath && parentPath !== `/${parts.slice(3).join("/")}`
          ? `/t/${encodeURIComponent(slug)}${parentPath}`
          : undefined,
    },
    { label: title },
  ];
  return (
    <Topbar
      eyebrow={eyebrow}
      title={title}
      breadcrumbs={breadcrumbs}
      actions={children}
      onOpenCommandPalette={controls?.openCommandPalette}
      onOpenHelp={controls?.openHelp}
    />
  );
}
