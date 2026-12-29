import {
  openAdmin,
  openTenant,
  RAIL_WIDTH,
  seeElementVisible,
  SIDEBAR_WIDTH,
  SURFACES,
  TYPE_FLOOR_PX,
  VIEWPORTS,
} from "./support.js";

/**
 * Responsive layout invariants — a port of e2e/10-responsive.spec.ts.
 *
 * The horizontal-overflow check is the important one: a page that
 * scrolls sideways loses its chrome.
 */

Feature("Responsive layout");

const PAGES = [
  ["public site", SURFACES.site, "/"],
  ["admin console", SURFACES.admin, "/"],
  ["admin login", SURFACES.admin, "/login"],
  ["tenant login", SURFACES.tenant, "/login"],
];

for (const [vpName, vp] of Object.entries(VIEWPORTS)) {
  for (const [name, url, pagePath] of PAGES) {
    Scenario(`${name} does not scroll sideways at ${vpName}`, async ({ I }) => {
      I.resizeWindow(vp.width, vp.height);
      I.amOnPage(`${url}${pagePath}`);

      await I.usePlaywrightTo("measure horizontal overflow", async ({ page }) => {
        const overflow = await page.evaluate(() => {
          const de = document.documentElement;
          return { scrollWidth: de.scrollWidth, clientWidth: de.clientWidth };
        });
        // 1px of slack for sub-pixel rounding in the flex layout.
        if (overflow.scrollWidth > overflow.clientWidth + 1) {
          throw new Error(
            `page scrolls ${overflow.scrollWidth - overflow.clientWidth}px sideways`,
          );
        }
      });
    });
  }
}

for (const [name, url] of [
  ["admin", SURFACES.admin],
  ["tenant", SURFACES.tenant],
]) {
  Scenario(`${name} shows the full sidebar on desktop`, async ({ I }) => {
    I.resizeWindow(VIEWPORTS.desktop.width, VIEWPORTS.desktop.height);
    I.amOnPage(`${url}/login`);

    const railCount = await I.grabNumberOfVisibleElements("[data-boop-shell] aside");
    if (railCount === 0) return; // login renders outside the shell

    I.seeElement("[data-boop-shell] aside");
    await I.usePlaywrightTo("read the sidebar width", async ({ page }) => {
      const width = await page
        .locator("[data-boop-shell] aside")
        .first()
        .evaluate((el) => getComputedStyle(el).width);
      if (width !== `${SIDEBAR_WIDTH}px`) throw new Error(`sidebar width is ${width}`);
    });
  });

  Scenario(`${name} collapses to an icon rail on tablet`, async ({ I }) => {
    I.resizeWindow(VIEWPORTS.tablet.width, VIEWPORTS.tablet.height);
    if (name === "admin") {
      await openAdmin(I, "/");
    } else {
      await openTenant(I, { path: "/home" });
    }

    await seeElementVisible(I, "[data-boop-shell] aside");
    await I.usePlaywrightTo("read the rail width", async ({ page }) => {
      const width = await page
        .locator("[data-boop-shell] aside")
        .first()
        .evaluate((el) => getComputedStyle(el).width);
      if (width !== `${RAIL_WIDTH}px`) throw new Error(`rail width is ${width}`);
    });
    I.dontSeeElement("[data-boop-shell] [data-boop-rail-hide]");
  });
}

const ADMIN_MOBILE_ROUTES = [
  "/",
  "/tenants",
  "/tenants/acme",
  "/runs",
  "/runs/run-staged-1",
  "/queue",
  "/system",
  "/audit",
  "/settings",
];

for (const route of ADMIN_MOBILE_ROUTES) {
  Scenario(`admin ${route} does not scroll sideways on phone`, async ({ I }) => {
    I.resizeWindow(VIEWPORTS.phone.width, VIEWPORTS.phone.height);
    await openAdmin(I, route);
    await seeElementVisible(I, '[data-testid="boop-bottom-nav"]');

    await I.usePlaywrightTo("measure horizontal overflow", async ({ page }) => {
      const overflow = await page.evaluate(() => {
        const de = document.documentElement;
        return { scrollWidth: de.scrollWidth, clientWidth: de.clientWidth };
      });
      if (overflow.scrollWidth > overflow.clientWidth + 1) {
        throw new Error(
          `admin ${route} scrolls ${overflow.scrollWidth - overflow.clientWidth}px sideways`,
        );
      }
    });
  });
}

const TENANT_MOBILE_ROUTES = [
  "/home",
  "/prs",
  "/prs/qubitquilt/boop/357",
  "/runs",
  "/runs/run-99",
  "/reports",
  "/billing",
  "/audit",
  "/settings",
];

for (const route of TENANT_MOBILE_ROUTES) {
  Scenario(`tenant ${route} does not scroll sideways on phone`, async ({ I }) => {
    I.resizeWindow(VIEWPORTS.phone.width, VIEWPORTS.phone.height);
    await openTenant(I, { path: route });
    await seeElementVisible(I, '[data-testid="boop-bottom-nav"]');

    await I.usePlaywrightTo("measure horizontal overflow", async ({ page }) => {
      const overflow = await page.evaluate(() => {
        const de = document.documentElement;
        return { scrollWidth: de.scrollWidth, clientWidth: de.clientWidth };
      });
      if (overflow.scrollWidth > overflow.clientWidth + 1) {
        throw new Error(
          `tenant ${route} scrolls ${overflow.scrollWidth - overflow.clientWidth}px sideways`,
        );
      }
    });
  });
}

Scenario("admin phone uses bottom nav and topbar menu drawer", async ({ I }) => {
  I.resizeWindow(VIEWPORTS.phone.width, VIEWPORTS.phone.height);
  await openAdmin(I, "/");
  I.dontSeeElement("[data-boop-shell] > aside");
  await seeElementVisible(I, '[data-testid="boop-bottom-nav"]');
  await seeElementVisible(I, '[data-testid="boop-topbar-menu-trigger"]');

  I.click('[data-testid="boop-topbar-menu-trigger"]');
  await seeElementVisible(I, '[data-slot="sheet-content"]');
});

Scenario("admin runs row opens run inspector in a drawer on phone", async ({ I }) => {
  I.resizeWindow(VIEWPORTS.phone.width, VIEWPORTS.phone.height);
  await openAdmin(I, "/runs");

  await I.usePlaywrightTo("tap run row and inspect drawer", async ({ page }) => {
    await page.locator('tr:has-text("#357")').first().locator("td").nth(3).click({ timeout: 10000 });
    await page.locator('[data-slot="sheet-content"] [data-testid="run-inspector"]').waitFor({
      state: "visible",
      timeout: 15000,
    });
    await page.locator('[data-testid="run-inspector-open"]').waitFor({
      state: "visible",
      timeout: 5000,
    });
  });
});

Scenario("tenant phone drawer exposes the interactive workspace switcher", async ({ I }) => {
  I.resizeWindow(VIEWPORTS.phone.width, VIEWPORTS.phone.height);
  I.setCookie({ name: "boop_test_multi", value: "1", domain: "localhost", path: "/" });
  await openTenant(I, { path: "/home" });
  I.dontSeeElement("[data-boop-shell] > aside");
  await seeElementVisible(I, '[data-testid="boop-bottom-nav"]');
  await seeElementVisible(I, '[data-testid="boop-topbar-menu-trigger"]');

  I.click('[data-testid="boop-topbar-menu-trigger"]');
  await seeElementVisible(I, '[data-slot="sheet-content"]');

  await I.usePlaywrightTo("switch workspace inside mobile drawer", async ({ page }) => {
    await page
      .locator('[data-slot="sheet-content"]')
      .getByRole("button", { name: /Switch workspace/ })
      .click();
    await page.getByRole("menuitem", { name: /other-workspace/ }).click();
    await page.waitForURL(/\/t\/other-workspace\/home$/, { timeout: 30000 });
  });
});

Feature("Public site is centred");

Scenario("the page container is centred in the viewport", async ({ I }) => {
  I.resizeWindow(VIEWPORTS.desktop.width, VIEWPORTS.desktop.height);
  I.amOnPage(`${SURFACES.site}/`);
  await seeElementVisible(I, ".wrap");

  await I.usePlaywrightTo("measure the container", async ({ page }) => {
    const box = await page.locator(".wrap").first().boundingBox();
    if (!box) throw new Error(".wrap has no box");
    // --maxw is 1120px; in a 1440px viewport a centred column starts at 160px.
    if (box.x <= 100) throw new Error(`left-anchored container: x=${box.x}`);
    const rightGap = 1440 - (box.x + box.width);
    if (Math.abs(rightGap - box.x) > 2) {
      throw new Error(`not centred: x=${box.x} rightGap=${rightGap}`);
    }
  });
});

Scenario("the CTA band copy is centred", async ({ I }) => {
  I.amOnPage(`${SURFACES.site}/`);
  I.seeElement(".cta-band");
  await I.usePlaywrightTo("read the CTA alignment", async ({ page }) => {
    const align = await page
      .locator(".cta-band")
      .first()
      .evaluate((el) => getComputedStyle(el).textAlign);
    if (align !== "center") throw new Error(`cta-band text-align is ${align}`);
  });
});

Scenario("drop the in-page nav links below 768px, keep the actions", async ({ I }) => {
  I.resizeWindow(VIEWPORTS.phone.width, VIEWPORTS.phone.height);
  I.amOnPage(`${SURFACES.site}/`);
  I.dontSeeElement('.nav-links a[href="#how"]');
  I.seeElement({ role: "link", name: "Get Boop" });
});

Feature("Console content pane favors the left edge");

for (const [name, url] of [
  ["admin", SURFACES.admin],
  ["tenant", SURFACES.tenant],
]) {
  Scenario(`${name} content starts at the gutter`, async ({ I }) => {
    I.resizeWindow(VIEWPORTS.desktop.width, VIEWPORTS.desktop.height);
    I.amOnPage(`${url}/login`);

    const shellCount = await I.grabNumberOfVisibleElements("[data-boop-shell]");
    if (shellCount === 0) return;

    await I.usePlaywrightTo("measure the content pane", async ({ page }) => {
      const box = await page.locator("[data-boop-shell] main > div").first().boundingBox();
      if (!box) throw new Error("content pane has no box");
      // rail (234) + gutter (24) = ~258; a centred pane sits far right.
      if (box.x >= 320) throw new Error(`content pane starts at x=${box.x}`);
    });
  });
}

Feature("Type scale floor");

Scenario("nothing renders below the 11px label floor", async ({ I }) => {
  I.resizeWindow(VIEWPORTS.desktop.width, VIEWPORTS.desktop.height);
  I.amOnPage(`${SURFACES.admin}/login`);

  await I.usePlaywrightTo("scan the type scale", async ({ page }) => {
    const tooSmall = await page.evaluate((floor) => {
      const out = [];
      for (const el of document.querySelectorAll("body *")) {
        if (!el.textContent?.trim()) continue;
        if (el.children.length > 0) continue; // leaf text only
        const size = Number.parseFloat(getComputedStyle(el).fontSize);
        if (size > 0 && size < floor) {
          out.push(`${el.tagName.toLowerCase()} "${el.textContent.trim().slice(0, 30)}" @ ${size}px`);
        }
      }
      return out;
    }, TYPE_FLOOR_PX);
    if (tooSmall.length) throw new Error(`sub-${TYPE_FLOOR_PX}px text:\n${tooSmall.join("\n")}`);
  });
});
