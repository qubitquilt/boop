import { pullRequestPageLabel } from "./page-labels";

/**
 * The tenant topbar's breadcrumb/title table. Pure so it can be tested
 * without a Next runtime, and so a new route without an entry fails a
 * coverage test instead of shipping a generic "Workspace" heading.
 */
export type PageMeta = { eyebrow: string; title: string };

export const TENANT_PAGE_META: Record<string, PageMeta> = {
  "/home": { eyebrow: "Workspace", title: "Overview" },
  "/goals": { eyebrow: "Workspace", title: "Goals" },
  "/tickets": { eyebrow: "Workspace", title: "Tickets" },
  "/runs": { eyebrow: "Workspace", title: "Runs" },
  "/prs": { eyebrow: "Workspace", title: "Pull requests" },
  "/reports": { eyebrow: "Workspace", title: "Reports" },
  "/knowledge": { eyebrow: "Workspace", title: "Knowledge" },
  "/billing": { eyebrow: "Workspace", title: "Billing" },
  "/audit": { eyebrow: "Workspace", title: "Audit log" },
  "/settings": { eyebrow: "Settings", title: "Settings" },
  "/settings/persona": { eyebrow: "Settings", title: "Persona" },
  "/settings/models": { eyebrow: "Settings", title: "Models" },
  "/settings/skills": { eyebrow: "Settings", title: "Skills" },
  "/settings/budget": { eyebrow: "Settings", title: "Budget" },
  "/settings/runner": { eyebrow: "Settings", title: "Runner" },
  "/settings/setup": { eyebrow: "Settings", title: "Setup" },
  "/settings/providers": { eyebrow: "Settings", title: "Providers" },
  "/settings/secrets": { eyebrow: "Settings", title: "Secrets" },
  "/settings/repos": { eyebrow: "Settings", title: "Repos" },
  "/settings/members": { eyebrow: "Settings", title: "Members" },
};

/**
 * The fallback is for paths the shell does not own (an unexpected URL),
 * never for a route that exists: `page-meta.test.ts` walks the app's
 * route tree and fails when a real route lands here.
 */
export const TENANT_PAGE_META_FALLBACK: PageMeta = {
  eyebrow: "Workspace",
  title: "Workspace",
};

export function tenantMetaFor(pathname: string): PageMeta {
  // pathname is the full path; the tenant segment is /t/<slug>/…
  const seg = "/" + (pathname.split("/").slice(3).join("/") || "home");
  if (TENANT_PAGE_META[seg]) return TENANT_PAGE_META[seg];
  if (seg.startsWith("/goals/")) {
    return { eyebrow: "Goals", title: "Goal detail" };
  }
  if (seg.startsWith("/knowledge/")) {
    return { eyebrow: "Knowledge", title: "Theme detail" };
  }
  if (seg.startsWith("/tickets/")) {
    return { eyebrow: "Tickets", title: "Ticket detail" };
  }
  if (seg.startsWith("/runs/")) {
    return { eyebrow: "Runs", title: "Run detail" };
  }
  if (seg.startsWith("/prs/")) {
    // Incomplete paths are reachable (a manual URL edit): never put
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
  return TENANT_PAGE_META_FALLBACK;
}
