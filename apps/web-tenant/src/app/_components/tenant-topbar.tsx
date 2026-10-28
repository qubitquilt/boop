"use client";

import { usePathname } from "next/navigation";
import { Topbar } from "@boop/ui";
import type { ReactNode } from "react";
import { pullRequestPageLabel } from "@/lib/page-labels";

// The tenant topbar — derives breadcrumbs from the current
// path. Lives at the top of the AppShell's main pane. Pages
// that need right-side actions (a search trigger, a primary
// button) pass them as children.

const pageMeta: Record<string, { eyebrow: string; title: string }> = {
  "/home": { eyebrow: "Workspace", title: "Home" },
  "/runs": { eyebrow: "Workspace", title: "Runs" },
  "/prs": { eyebrow: "Workspace", title: "Pull requests" },
  "/reports": { eyebrow: "Workspace", title: "Reports" },
  "/billing": { eyebrow: "Workspace", title: "Billing" },
  "/audit": { eyebrow: "Workspace", title: "Audit log" },
  "/settings": { eyebrow: "Settings", title: "Settings" },
  "/settings/persona": { eyebrow: "Settings", title: "Persona" },
  "/settings/models": { eyebrow: "Settings", title: "Models" },
  "/settings/skills": { eyebrow: "Settings", title: "Skills" },
  "/settings/budget": { eyebrow: "Settings", title: "Budget" },
  "/settings/runner": { eyebrow: "Settings", title: "Runner" },
  "/settings/setup": { eyebrow: "Settings", title: "Setup" },
  "/settings/secrets": { eyebrow: "Settings", title: "Secrets" },
  "/settings/repos": { eyebrow: "Settings", title: "Repos" },
  "/settings/members": { eyebrow: "Settings", title: "Members" },
};

function metaFor(path: string): { eyebrow: string; title: string } {
  // path is the segment after /t/[slug]/
  const seg = "/" + (path.split("/").slice(3).join("/") || "home");
  if (pageMeta[seg]) return pageMeta[seg];
  if (seg.startsWith("/runs/")) {
    return { eyebrow: "Runs", title: "Run detail" };
  }
  if (seg.startsWith("/prs/")) {
    // seg is "/prs/<owner>/<repo>/<number>". Incomplete paths are
    // reachable (including from a manual URL edit): never put
    // "undefined" into the page heading.
    const [, , owner, repo, number] = seg.split("/");
    if (!owner || !repo || !number) {
      return { eyebrow: "Pull requests", title: "Pull request" };
    }
    return {
      eyebrow: "Pull requests",
      title: pullRequestPageLabel(owner, repo, number),
    };
  }
  if (seg.startsWith("/settings/")) {
    return { eyebrow: "Settings", title: "Settings" };
  }
  // No dev-time warning: this runs during render (client), so a route
  // without an entry would log on every render and trip the e2e
  // no-console-error assertions.
  return { eyebrow: "Workspace", title: "Workspace" };
}

export function TenantTopbar({ children }: { children?: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const { eyebrow, title } = metaFor(pathname);
  return <Topbar eyebrow={eyebrow} title={title} actions={children} />;
}
