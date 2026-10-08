import { expect, test } from "@playwright/test";

import { collectPageErrors } from "./lib/console";
import { SURFACES } from "./lib/surfaces";

/**
 * The three surfaces must actually be styled.
 *
 * This suite exists because of a real incident: `pnpm build` was run
 * while `pnpm dev` was up, the production build clobbered the dev
 * server's assets, and every page served HTML pointing at a
 * stylesheet that 404'd. The DOM still carried all its inline
 * styles, so it looked like a CSS bug rather than a stale build.
 *
 * Every assertion below fails on an unstyled page. Keep them blunt:
 * if the page loses its CSS, they go red.
 */

const SURFACES_UNDER_TEST = [
  { name: "public site", url: SURFACES.site, path: "/" },
  { name: "admin console", url: SURFACES.admin, path: "/login" },
  { name: "tenant console", url: SURFACES.tenant, path: "/login" },
] as const;

for (const surface of SURFACES_UNDER_TEST) {
  test.describe(`${surface.name} renders styled`, () => {
    test.use({ baseURL: surface.url });

    test("serves a stylesheet that actually resolves", async ({ page }) => {
      const failed: string[] = [];
      page.on("response", (res) => {
        if (res.url().includes("/_next/static/css/") && res.status() >= 400) {
          failed.push(`${res.status()} ${res.url()}`);
        }
      });

      await page.goto(surface.path, { waitUntil: "load" });
      expect(failed, `stylesheet request failed: ${failed.join(", ")}`).toHaveLength(0);
    });

    test("the token custom properties resolve to real values", async ({
      page,
    }) => {
      await page.goto(surface.path, { waitUntil: "load" });

      const tokens = await page.evaluate(() => {
        const s = getComputedStyle(document.documentElement);
        return {
          bg: s.getPropertyValue("--boop-bg").trim(),
          fg: s.getPropertyValue("--boop-fg").trim(),
          fontSize: s.getPropertyValue("--boop-font-size").trim(),
          fontUi: s.getPropertyValue("--boop-font-ui").trim(),
        };
      });

      expect(tokens.bg, "--boop-bg undefined: tokens.css did not load").toBeTruthy();
      expect(tokens.fg).toBeTruthy();
      expect(tokens.fontSize).toBeTruthy();
      expect(tokens.fontUi).toBeTruthy();
    });

    test("body uses Inter at the shipped body size", async ({ page }) => {
      await page.goto(surface.path, { waitUntil: "load" });

      const body = await page.evaluate(() => {
        const s = getComputedStyle(document.body);
        return { family: s.fontFamily, size: s.fontSize };
      });

      // next/font self-hosts Inter; the resolved family names it even
      // before the file finishes downloading.
      expect(body.family).toContain("Inter");
      expect(body.family).not.toContain("Times");
      expect(Number.parseFloat(body.size)).toBeGreaterThanOrEqual(13);
    });

    test("the dark canvas is painted", async ({ page }) => {
      await page.goto(surface.path, { waitUntil: "load" });
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      // #111113 => rgb(17, 17, 19). A white/transparent body means the
      // tokens never applied.
      expect(bg).not.toBe("rgba(0, 0, 0, 0)");
      expect(bg).not.toBe("rgb(255, 255, 255)");
    });

    test("logs no console errors", async ({ page }) => {
      const errors = collectPageErrors(page);
      await page.goto(surface.path, { waitUntil: "load" });
      expect(errors, errors.join("\n")).toHaveLength(0);
    });
  });
}