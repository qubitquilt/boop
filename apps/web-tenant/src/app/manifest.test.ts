import { describe, expect, test } from "bun:test";
import manifest from "./manifest";

describe("tenant web app manifest", () => {
  test("declares standalone metadata and theme colors", () => {
    const m = manifest();
    expect(m.id).toBe("/");
    expect(m.name).toBe("BoopPr");
    expect(m.short_name).toBe("BoopPr");
    expect(m.start_url).toBe("/");
    expect(m.scope).toBe("/");
    expect(m.display).toBe("standalone");
    expect(m.background_color).toBe("#0B0914");
    expect(m.theme_color).toBe("#0B0914");
  });

  test("includes 192 and 512 icons for both any and maskable purposes", () => {
    const icons = manifest().icons ?? [];
    for (const sizes of ["192x192", "512x512"]) {
      for (const purpose of ["any", "maskable"]) {
        expect(
          icons.some(
            (icon) =>
              icon.sizes === sizes &&
              icon.purpose === purpose &&
              icon.type === "image/png",
          ),
        ).toBe(true);
      }
    }
  });
});
