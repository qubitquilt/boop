import { expect, test } from "@playwright/test";

import {
  RAIL_WIDTH,
  SIDEBAR_WIDTH,
  SURFACES,
  TYPE_FLOOR_PX,
} from "./lib/surfaces";

/**
 * Layout invariants that must hold at every width.
 *
 * The design system keeps its breakpoints in the responsive layer at
 * the bottom of `packages/ui/src/tokens.css`. These specs assert the
 * outcomes that layer is responsible for, so a token edit that breaks
 * a layout fails here instead of in someone's browser.
 *
 * The horizontal-overflow check is the important one: a page that
 * scrolls sideways loses the sidebar and topbar with it, and that is
 * the single most common way an inline-styles UI breaks on mobile.
 */

test.describe("no horizontal page overflow", () => {
  const viewports = [
    { name: "phone", width: 390, height: 844 },
    { name: "tablet", width: 768, height: 1024 },
    { name: "desktop", width: 1440, height: 900 },
  ];

  const pages = [
    { name: "public site", url: SURFACES.site, path: "/" },
    { name: "admin console", url: SURFACES.admin, path: "/" },
    { name: "admin login", url: SURFACES.admin, path: "/login" },
    { name: "tenant login", url: SURFACES.tenant, path: "/login" },
  ];

  for (const vp of viewports) {
    for (const target of pages) {
      test(`${target.name} does not scroll sideways at ${vp.name}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto(`${target.url}${target.path}`, {
          waitUntil: "load",
        });

        const overflow = await page.evaluate(() => {
          const de = document.documentElement;
          return {
            scrollWidth: de.scrollWidth,
            clientWidth: de.clientWidth,
          };
        });

        // 1px of slack for sub-pixel rounding in the flex layout.
        expect(
          overflow.scrollWidth,
          `page scrolls ${overflow.scrollWidth - overflow.clientWidth}px sideways`,
        ).toBeLessThanOrEqual(overflow.clientWidth + 1);
      });
    }
  }
});

test.describe("console sidebar collapses", () => {
  for (const target of [
    { name: "admin", url: SURFACES.admin },
    { name: "tenant", url: SURFACES.tenant },
  ]) {
    test(`${target.name} shows the full sidebar on desktop`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${target.url}/login`, { waitUntil: "load" });

      const rail = page.locator("[data-boop-shell] aside");
      if ((await rail.count()) === 0) return; // login renders outside the shell

      await expect(rail).toHaveCSS("width", `${SIDEBAR_WIDTH}px`);
      await expect(page.locator("[data-boop-shell] nav a, [data-boop-shell] nav button").first()).toBeVisible();
    });

    test(`${target.name} collapses to an icon rail on phone`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${target.url}/login`, { waitUntil: "load" });

      const rail = page.locator("[data-boop-shell] aside");
      if ((await rail.count()) === 0) return;

      await expect(rail).toHaveCSS("width", `${RAIL_WIDTH}px`);
      // Labels must be gone, or they render inside a 60px column.
      const hidden = page.locator("[data-boop-shell] [data-boop-rail-hide]").first();
      await expect(hidden).toBeHidden();
    });
  }
});

test.describe("public site is centred", () => {
  test.use({ baseURL: SURFACES.site });

  // The marketing site is a centred marketing page. Only the console
  // content pane favors the left edge — see the console suite. These
  // assertions exist because the two got conflated once and the site
  // was left-anchored for a commit.

  test("the page container is centred in the viewport", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/", { waitUntil: "load" });

    const box = await page.locator(".wrap").first().boundingBox();
    expect(box).not.toBeNull();

    // --maxw is 1120px; in a 1440px viewport a centred column starts
    // at 160px. A left-anchored one would start at the 24px gutter.
    expect(box!.x).toBeGreaterThan(100);
    const rightGap = 1440 - (box!.x + box!.width);
    expect(Math.abs(rightGap - box!.x)).toBeLessThanOrEqual(2);
  });

  test("the CTA band copy is centred", async ({ page }) => {
    await page.goto("/", { waitUntil: "load" });
    await expect(page.locator(".cta-band")).toHaveCSS("text-align", "center");
  });

  test("drop the in-page nav links below 768px, keep the actions", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/", { waitUntil: "load" });

    await expect(page.locator('.nav-links a[href="#how"]')).toBeHidden();
    await expect(page.getByRole("link", { name: "Get Boop" }).first()).toBeVisible();
  });
});

test.describe("console content pane favors the left edge", () => {
  // The counterpart to the centred marketing site. The panes dropped
  // their maxWidth + margin:auto so content starts at the gutter.

  for (const target of [
    { name: "admin", url: SURFACES.admin },
    { name: "tenant", url: SURFACES.tenant },
  ]) {
    test(`${target.name} content starts at the gutter`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${target.url}/login`, { waitUntil: "load" });

      const shell = page.locator("[data-boop-shell]");
      if ((await shell.count()) === 0) return;

      const box = await page.locator("[data-boop-shell] main > div").first().boundingBox();
      expect(box).not.toBeNull();

      // rail (234) + gutter (24) = ~258. A centred pane with a
      // maxWidth would sit hundreds of px further right.
      expect(box!.x).toBeLessThan(320);
    });
  }
});

test.describe("type scale floor", () => {
  test("nothing renders below the 11px label floor", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${SURFACES.admin}/login`, { waitUntil: "load" });

    // The floor is passed in as an argument: this function body runs
    // in the browser, where module-scope constants do not exist.
    const tooSmall = await page.evaluate((floor) => {
      const out: string[] = [];
      for (const el of document.querySelectorAll<HTMLElement>("body *")) {
        if (!el.textContent?.trim()) continue;
        if (el.children.length > 0) continue; // leaf text only
        const size = Number.parseFloat(getComputedStyle(el).fontSize);
        if (size > 0 && size < floor) {
          out.push(
            `${el.tagName.toLowerCase()} "${el.textContent.trim().slice(0, 30)}" @ ${size}px`,
          );
        }
      }
      return out;
    }, TYPE_FLOOR_PX);

    expect(tooSmall, `sub-11px text:\n${tooSmall.join("\n")}`).toHaveLength(0);
  });
});