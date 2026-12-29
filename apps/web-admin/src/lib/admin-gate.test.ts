import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ADMIN_GATED_PREFIXES, isGatedAdminPath } from "./admin-gate";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.join(HERE, "..", "app");

/**
 * Routes the gate deliberately leaves open: `/` is the shell, `/login` is
 * where the gate sends everyone else, and `/offline` is the service worker's
 * unauthenticated offline fallback.
 */
const UNGATED_ROUTES = new Set(["/", "/login", "/offline"]);

/** Every route the admin app renders, as an absolute path. */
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

describe("admin gate coverage", () => {
  test("every admin route is behind the gate", () => {
    const routes = adminRoutes();
    expect(routes.length > 0).toBe(true);

    const ungated = routes.filter(
      (route) => !UNGATED_ROUTES.has(route) && !isGatedAdminPath(route),
    );
    if (ungated.length > 0) {
      throw new Error(
        `Add these routes to ADMIN_GATED_PREFIXES (lib/admin-gate.ts): ${ungated.join(", ")}`,
      );
    }
  });

  test("the gate matches on a segment boundary, not a string prefix", () => {
    expect(isGatedAdminPath("/tenants")).toBe(true);
    expect(isGatedAdminPath("/tenants/acme")).toBe(true);
    expect(isGatedAdminPath("/tenantsx")).toBe(false);
    expect(isGatedAdminPath("/retrospectives")).toBe(true);
    expect(isGatedAdminPath("/")).toBe(false);
    expect(isGatedAdminPath("/login")).toBe(false);
    expect(isGatedAdminPath("/offline")).toBe(false);
    expect(isGatedAdminPath("/manifest.webmanifest")).toBe(false);
    // The proxy paths stay open; the receiver answers them on its own.
    expect(isGatedAdminPath("/api/admin/retrospectives")).toBe(false);
    expect(isGatedAdminPath("/auth/callback")).toBe(false);
  });

  test("the prefix list has no accidental duplicates or trailing slashes", () => {
    for (const prefix of ADMIN_GATED_PREFIXES) {
      expect(prefix.startsWith("/")).toBe(true);
      expect(prefix.endsWith("/")).toBe(false);
      expect(prefix).not.toBe("/");
    }
    expect(new Set(ADMIN_GATED_PREFIXES).size).toBe(ADMIN_GATED_PREFIXES.length);
  });
});
