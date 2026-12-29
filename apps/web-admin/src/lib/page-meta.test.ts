import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADMIN_PAGE_META,
  ADMIN_PAGE_META_FALLBACK,
  adminMetaFor,
} from "./page-meta";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.join(HERE, "..", "app");

/** Every route the admin shell renders, including /login and details. */
function adminRoutes(): string[] {
  const files = readdirSync(APP_DIR, { recursive: true, encoding: "utf8" }) as string[];
  return files
    .filter((f) => f.endsWith(`${path.sep}page.tsx`) || f === "page.tsx")
    .map((f) => {
      const rel = f.replace(/page\.tsx$/, "").replace(/[\\/]+$/, "");
      const seg = rel
        .split(path.sep)
        .filter(Boolean)
        .map((part) => (part.startsWith("[") ? "sample-id" : part));
      return seg.length ? `/${seg.join("/")}` : "/";
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The label each route must resolve to. The map is deliberate: a new
 * route fails until it has an expectation, and a prefix branch cannot
 * quietly hand it a generic heading.
 */
const EXPECTED_TITLE: Record<string, string> = {
  "/": "Welcome",
  "/audit": "Audit log",
  "/billing": "Billing",
  "/login": "Sign in",
  "/metrics": "Metrics",
  "/metrics/errors": "Error overlay",
  "/metrics/series": "Series explorer",
  "/offline": "Offline",
  "/queue": "Queue",
  "/retrospectives": "Retrospectives",
  "/runs": "Runs",
  "/runs/sample-id": "Run detail",
  "/settings": "Settings",
  "/settings/admins": "Admins",
  "/settings/brand": "Brand kit",
  "/settings/feature-flags": "Feature flags",
  "/settings/persona-preview": "Persona preview",
  "/settings/profiles": "Runner profiles",
  "/settings/secret-rotation": "Secret rotation",
  "/system": "System",
  "/tenants": "Tenants",
  "/tenants/sample-id": "Tenant detail",
};

describe("admin page metadata coverage", () => {
  test("every admin route has an expectation, and resolves to it", () => {
    const routes = adminRoutes();
    expect(routes.length > 0).toBe(true);

    const missing = routes.filter((route) => !(route in EXPECTED_TITLE));
    if (missing.length > 0) {
      throw new Error(
        `Add these routes to EXPECTED_TITLE (and ADMIN_PAGE_META): ${missing.join(", ")}`,
      );
    }

    const wrong = routes.filter((route) => adminMetaFor(route).title !== EXPECTED_TITLE[route]);
    if (wrong.length > 0) {
      throw new Error(
        `Wrong page title for: ${wrong
          .map((route) => `${route} → "${adminMetaFor(route).title}" (want "${EXPECTED_TITLE[route]}")`)
          .join("; ")}`,
      );
    }
  });

  test("no expectation is left behind for a route that no longer exists", () => {
    const routes = new Set(adminRoutes());
    const stale = Object.keys(EXPECTED_TITLE).filter((route) => !routes.has(route));
    expect(stale.length === 0 ? "none" : stale.join(", ")).toBe("none");
  });

  test("the fallback is only reachable for paths the shell does not own", () => {
    expect(adminMetaFor("/not-a-route")).toBe(ADMIN_PAGE_META_FALLBACK);
  });

  test("the table itself has no blank titles", () => {
    for (const meta of Object.values(ADMIN_PAGE_META)) {
      expect(meta.title.trim()).not.toBe("");
      expect(meta.eyebrow.trim()).not.toBe("");
    }
  });
});
