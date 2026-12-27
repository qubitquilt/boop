"use client";

import { usePathname } from "next/navigation";
import { Topbar, type TopbarBreadcrumb } from "@boop/ui";
import type { ReactNode } from "react";
import { adminMetaFor } from "@/lib/page-meta";
import { useAdminShellControls } from "./admin-shell";

const EYEBROW_HREFS: Record<string, string> = {
  Tenants: "/tenants",
  Runs: "/runs",
  Metrics: "/metrics",
  Settings: "/settings",
};

export function AdminTopbar({ children }: { children?: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const controls = useAdminShellControls();
  const { eyebrow, title } = adminMetaFor(pathname);
  const parentHref = EYEBROW_HREFS[eyebrow];
  const breadcrumbs: TopbarBreadcrumb[] = [
    {
      label: eyebrow,
      href: parentHref && parentHref !== pathname ? parentHref : undefined,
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
