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
      return `/${seg.join("/")}` || "/";
    });
}

describe("admin page metadata coverage", () => {
  test("every admin route resolves to a real title, not the fallback", () => {
    const routes = adminRoutes();
    expect(routes.length > 0).toBe(true);
    const missing = routes.filter((route) => adminMetaFor(route) === ADMIN_PAGE_META_FALLBACK);
    if (missing.length > 0) {
      throw new Error(
        `Add these routes to ADMIN_PAGE_META (or a prefix branch): ${missing.join(", ")}`,
      );
    }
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
