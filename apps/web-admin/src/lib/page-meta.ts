/**
 * The admin topbar's breadcrumb/title table. Pure so it can be tested
 * without a Next runtime, and so a new route without an entry fails a
 * coverage test instead of shipping a generic "Boop admin" heading.
 */
export type PageMeta = { eyebrow: string; title: string };

export const ADMIN_PAGE_META: Record<string, PageMeta> = {
  "/": { eyebrow: "Platform", title: "Welcome" },
  // The shell wraps /login too, so this page's topbar IS its heading.
  "/login": { eyebrow: "Platform", title: "Sign in" },
  "/offline": { eyebrow: "Platform", title: "Offline" },
  "/tenants": { eyebrow: "Platform", title: "Tenants" },
  "/runs": { eyebrow: "Runs", title: "Runs" },
  "/queue": { eyebrow: "Runs", title: "Queue" },
  "/system": { eyebrow: "Platform", title: "System" },
  "/metrics": { eyebrow: "Platform", title: "Metrics" },
  "/metrics/series": { eyebrow: "Metrics", title: "Series explorer" },
  "/metrics/errors": { eyebrow: "Metrics", title: "Error overlay" },
  "/audit": { eyebrow: "Platform", title: "Audit log" },
  "/billing": { eyebrow: "Platform", title: "Billing" },
  "/settings": { eyebrow: "Settings", title: "Settings" },
  "/settings/profiles": { eyebrow: "Settings", title: "Runner profiles" },
  "/settings/admins": { eyebrow: "Settings", title: "Admins" },
  "/settings/feature-flags": { eyebrow: "Settings", title: "Feature flags" },
  "/settings/secret-rotation": { eyebrow: "Settings", title: "Secret rotation" },
  "/settings/persona-preview": { eyebrow: "Settings", title: "Persona preview" },
  "/settings/brand": { eyebrow: "Settings", title: "Brand kit" },
  "/retrospectives": { eyebrow: "Platform", title: "Retrospectives" },
};

/**
 * The fallback is for paths the shell does not own (an unexpected URL),
 * never for a route that exists: `page-meta.test.ts` walks the app's
 * route tree and fails when a real route lands here.
 */
export const ADMIN_PAGE_META_FALLBACK: PageMeta = {
  eyebrow: "Platform",
  title: "Boop admin",
};

export function adminMetaFor(path: string): PageMeta {
  if (ADMIN_PAGE_META[path]) return ADMIN_PAGE_META[path];
  if (path.startsWith("/tenants/")) {
    // "Tenant detail", not the raw id: the heading outline should not
    // lead with an opaque identifier. The tab title carries the id and
    // the display name is the page's h2.
    return { eyebrow: "Tenants", title: "Tenant detail" };
  }
  if (path.startsWith("/runs/")) {
    return { eyebrow: "Runs", title: "Run detail" };
  }
  return ADMIN_PAGE_META_FALLBACK;
}
