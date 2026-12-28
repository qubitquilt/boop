import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "./manifest";

const PUBLIC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../public",
);

const EXPECTED_ICONS = [
  { src: "/icons/icon-192.png", sizes: "192x192", purpose: "any" },
  { src: "/icons/icon-192-maskable.png", sizes: "192x192", purpose: "maskable" },
  { src: "/icons/icon-512.png", sizes: "512x512", purpose: "any" },
  { src: "/icons/icon-512-maskable.png", sizes: "512x512", purpose: "maskable" },
] as const;

describe("admin web app manifest", () => {
  test("declares standalone metadata and theme colors", () => {
    const m = manifest();
    expect(m.id).toBe("/");
    expect(m.name).toBe("BoopPr Admin");
    expect(m.short_name).toBe("Boop Admin");
    expect(m.start_url).toBe("/");
    expect(m.scope).toBe("/");
    expect(m.display).toBe("standalone");
    expect(m.background_color).toBe("#0B0914");
    expect(m.theme_color).toBe("#0B0914");
  });

  test("includes 192 and 512 icons for both any and maskable purposes with existing files", () => {
    const icons = manifest().icons ?? [];
    for (const expected of EXPECTED_ICONS) {
      expect(
        icons.some(
          (icon) =>
            icon.src === expected.src &&
            icon.sizes === expected.sizes &&
            icon.purpose === expected.purpose &&
            icon.type === "image/png",
        ),
      ).toBe(true);
      expect(existsSync(path.join(PUBLIC_DIR, expected.src.slice(1)))).toBe(true);
    }
  });

  test("includes quick-launch shortcuts to core admin routes", () => {
    const urls = (manifest().shortcuts ?? []).map((s) => s.url);
    expect(urls.join(",")).toBe("/runs,/queue,/tenants,/system");
  });
});
