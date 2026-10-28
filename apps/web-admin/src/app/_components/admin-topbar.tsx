"use client";

import { usePathname } from "next/navigation";
import { Topbar } from "@boop/ui";
import type { ReactNode } from "react";

// The admin topbar — derives breadcrumbs from the current
// path. Lives at the top of the AppShell's main pane. Pages
// that need right-side actions (a search trigger, a primary
// button) pass them as children.

const pageMeta: Record<string, { eyebrow: string; title: string }> = {
  "/": { eyebrow: "Platform", title: "Welcome" },
  // The shell wraps /login too, so this page's topbar IS its heading.
  // Without this entry the topbar fell back to "Boop admin", which made
  // that the sign-in page's only (and badly named) h1.
  "/login": { eyebrow: "Platform", title: "Sign in" },
  "/tenants": { eyebrow: "Platform", title: "Tenants" },
  "/tenants/[id]": { eyebrow: "Tenants", title: "Tenant detail" },
  // BOOP-133: the global runs surface.
  "/runs": { eyebrow: "Platform", title: "Runs" },
  "/runs/[id]": { eyebrow: "Runs", title: "Run detail" },
  // BOOP-141: the system-health page.
  "/system": { eyebrow: "Platform", title: "System" },
  "/metrics": { eyebrow: "Platform", title: "Metrics" },
  "/metrics/series": { eyebrow: "Metrics", title: "Series explorer" },
  "/metrics/errors": { eyebrow: "Metrics", title: "Error overlay" },
  "/audit": { eyebrow: "Platform", title: "Audit log" },
  "/billing": { eyebrow: "Platform", title: "Billing" },
  "/settings": { eyebrow: "Settings", title: "Settings" },
  "/settings/admins": { eyebrow: "Settings", title: "Admins" },
  "/settings/feature-flags": { eyebrow: "Settings", title: "Feature flags" },
  "/settings/secret-rotation": { eyebrow: "Settings", title: "Secret rotation" },
  "/settings/persona-preview": { eyebrow: "Settings", title: "Persona preview" },
  "/settings/brand": { eyebrow: "Settings", title: "Brand kit" },
  // BOOP-103. "Platform", not "Settings": retrospectives are platform data
  // and the tenant console never reads them.
  "/retrospectives": { eyebrow: "Platform", title: "Retrospectives" },
};

function metaFor(path: string): { eyebrow: string; title: string } {
  if (pageMeta[path]) return pageMeta[path];
  if (path.startsWith("/tenants/")) {
    // "Tenant detail", not the raw id: the heading outline should not
    // lead with an opaque identifier. The tab title carries the id
    // (the page's generateMetadata) and the display name is the h2.
    return { eyebrow: "Tenants", title: "Tenant detail" };
  }
  if (path.startsWith("/runs/")) {
    return { eyebrow: "Runs", title: "Run detail" };
  }
  // No dev-time warning here: this runs during render, so a route
  // without an entry would log on every render and trip the e2e
  // no-console-error assertions. A missing entry falls back to the
  // shell title and is fixed by adding it to pageMeta.
  return { eyebrow: "Platform", title: "Boop admin" };
}

export function AdminTopbar({ children }: { children?: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const { eyebrow, title } = metaFor(pathname);
  return <Topbar eyebrow={eyebrow} title={title} actions={children} />;
}
