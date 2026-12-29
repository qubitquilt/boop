import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  TENANT_PAGE_META,
  TENANT_PAGE_META_FALLBACK,
  tenantMetaFor,
} from "./page-meta";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.join(HERE, "..", "app");

const DYNAMIC: Record<string, string> = {
  "[slug]": "acme",
  "[owner]": "qubitquilt",
  "[repo]": "boop",
  "[number]": "357",
  "[id]": "run-99",
  "[ticketId]": "tkt-1",
  "[themeId]": "theme-1",
};

/** Every route under /t/[slug] that renders the tenant shell. */
function tenantRoutes(): string[] {
  const files = readdirSync(path.join(APP_DIR, "t", "[slug]"), {
    recursive: true,
    encoding: "utf8",
  }) as string[];
  return files
    .filter((f) => f.endsWith(`${path.sep}page.tsx`) || f === "page.tsx")
    .map((f) => {
      const rel = f.replace(/page\.tsx$/, "").replace(/[\\/]+$/, "");
      const seg = rel
        .split(path.sep)
        .filter(Boolean)
        .map((part) => DYNAMIC[part] ?? part);
      return `/t/acme${seg.length ? `/${seg.join("/")}` : ""}`;
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The label each route must resolve to. The map is deliberate: a new
 * route fails until it has an expectation, and a prefix branch cannot
 * quietly hand it a generic heading.
 */
const EXPECTED_TITLE: Record<string, string> = {
  "/t/acme/audit": "Audit log",
  "/t/acme/billing": "Billing",
  "/t/acme/goals": "Goals",
  "/t/acme/goals/run-99": "Goal detail",
  "/t/acme/home": "Overview",
  "/t/acme/knowledge": "Knowledge",
  "/t/acme/knowledge/theme-1": "Theme detail",
  "/t/acme/prs": "Pull requests",
  "/t/acme/prs/qubitquilt/boop/357": "qubitquilt/boop#357",
  "/t/acme/reports": "Reports",
  "/t/acme/tickets": "Tickets",
  "/t/acme/tickets/tkt-1": "Ticket detail",
  "/t/acme/runs": "Runs",
  "/t/acme/runs/run-99": "Run detail",
  "/t/acme/settings": "Settings",
  "/t/acme/settings/budget": "Budget",
  "/t/acme/settings/members": "Members",
  "/t/acme/settings/models": "Models",
  "/t/acme/settings/persona": "Persona",
  "/t/acme/settings/providers": "Providers",
  "/t/acme/settings/repos": "Repos",
  "/t/acme/settings/runner": "Runner",
  "/t/acme/settings/secrets": "Secrets",
  "/t/acme/settings/setup": "Setup",
  "/t/acme/settings/skills": "Skills",
};

describe("tenant page metadata coverage", () => {
  test("every tenant route has an expectation, and resolves to it", () => {
    const routes = tenantRoutes();
    expect(routes.length > 0).toBe(true);

    const missing = routes.filter((route) => !(route in EXPECTED_TITLE));
    if (missing.length > 0) {
      throw new Error(
        `Add these routes to EXPECTED_TITLE (and TENANT_PAGE_META): ${missing.join(", ")}`,
      );
    }

    const wrong = routes.filter(
      (route) => tenantMetaFor(route).title !== EXPECTED_TITLE[route],
    );
    if (wrong.length > 0) {
      throw new Error(
        `Wrong page title for: ${wrong
          .map(
            (route) =>
              `${route} → "${tenantMetaFor(route).title}" (want "${EXPECTED_TITLE[route]}")`,
          )
          .join("; ")}`,
      );
    }
  });

  test("no expectation is left behind for a route that no longer exists", () => {
    const routes = new Set(tenantRoutes());
    const stale = Object.keys(EXPECTED_TITLE).filter(
      (route) => !routes.has(route),
    );
    expect(stale.length === 0 ? "none" : stale.join(", ")).toBe("none");
  });

  test("the fallback is only reachable for paths the shell does not own", () => {
    expect(tenantMetaFor("/t/acme/not-a-route")).toBe(
      TENANT_PAGE_META_FALLBACK,
    );
  });

  test("the table itself has no blank titles", () => {
    for (const meta of Object.values(TENANT_PAGE_META)) {
      expect(meta.title.trim()).not.toBe("");
      expect(meta.eyebrow.trim()).not.toBe("");
    }
  });
});
