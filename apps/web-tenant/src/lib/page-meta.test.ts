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
        .map((part) =>
          part.startsWith("[")
            ? part === "[id]"
              ? "run-99"
              : part === "[number]"
                ? "357"
                : part === "[repo]"
                  ? "boop"
                  : part === "[owner]"
                    ? "qubitquilt"
                    : "acme"
            : part,
        );
      return `/t/acme${seg.length ? `/${seg.join("/")}` : ""}`;
    });
}

describe("tenant page metadata coverage", () => {
  test("every tenant route resolves to a real title, not the fallback", () => {
    const routes = tenantRoutes();
    expect(routes.length > 0).toBe(true);
    const missing = routes.filter((route) => tenantMetaFor(route) === TENANT_PAGE_META_FALLBACK);
    if (missing.length > 0) {
      throw new Error(
        `Add these routes to TENANT_PAGE_META (or a prefix branch): ${missing.join(", ")}`,
      );
    }
  });

  test("the fallback is only reachable for paths the shell does not own", () => {
    expect(tenantMetaFor("/t/acme/not-a-route")).toBe(TENANT_PAGE_META_FALLBACK);
  });

  test("the table itself has no blank titles", () => {
    for (const meta of Object.values(TENANT_PAGE_META)) {
      expect(meta.title.trim()).not.toBe("");
      expect(meta.eyebrow.trim()).not.toBe("");
    }
  });
});
