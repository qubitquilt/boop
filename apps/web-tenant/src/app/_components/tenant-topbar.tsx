"use client";

import { usePathname } from "next/navigation";
import { Topbar } from "@boop/ui";
import type { ReactNode } from "react";
import { tenantMetaFor } from "@/lib/page-meta";

// The tenant topbar — derives breadcrumbs from the current path. Lives
// at the top of the AppShell's main pane. Pages that need right-side
// actions (a search trigger, a primary button) pass them as children.
//
// The route → title table lives in lib/page-meta.ts (pure, so it can be
// covered by a test that walks the route tree). A route without an
// entry fails that test instead of shipping a generic heading.
export function TenantTopbar({ children }: { children?: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const { eyebrow, title } = tenantMetaFor(pathname);
  return <Topbar eyebrow={eyebrow} title={title} actions={children} />;
}
