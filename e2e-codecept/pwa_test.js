import { openTenant, seeElementVisible, SURFACES, VIEWPORTS } from "./support.js";

/**
 * Installable PWA contracts for the admin and tenant consoles.
 */

Feature("PWA installability");

const APPS = [
  { name: "admin", url: SURFACES.admin, appName: "BoopPr Admin" },
  { name: "tenant", url: SURFACES.tenant, appName: "BoopPr" },
];

for (const app of APPS) {
  Scenario(`${app.name} serves a valid standalone manifest and PNG icons`, async ({ I }) => {
    await I.usePlaywrightTo(`verify ${app.name} manifest and icons`, async ({ page }) => {
      const res = await page.request.get(`${app.url}/manifest.webmanifest`);
      if (res.status() !== 200) {
        throw new Error(`${app.name} manifest returned ${res.status()}`);
      }
      const manifest = await res.json();
      if (manifest.display !== "standalone") {
        throw new Error(`expected display standalone, got ${manifest.display}`);
      }
      if (manifest.start_url !== "/") {
        throw new Error(`expected start_url /, got ${manifest.start_url}`);
      }
      if (manifest.name !== app.appName) {
        throw new Error(`expected name ${app.appName}, got ${manifest.name}`);
      }

      const icons = manifest.icons ?? [];
      for (const sizes of ["192x192", "512x512"]) {
        for (const purpose of ["any", "maskable"]) {
          if (!icons.some((icon) => icon.sizes === sizes && icon.purpose === purpose)) {
            throw new Error(`missing ${sizes} ${purpose} icon in ${app.name} manifest`);
          }
        }
      }

      const iconPaths = [...new Set([...icons.map((i) => i.src), "/icons/apple-icon-180.png"])];
      for (const iconPath of iconPaths) {
        const iconRes = await page.request.get(`${app.url}${iconPath}`);
        if (iconRes.status() !== 200) {
          throw new Error(`${app.name} icon ${iconPath} returned ${iconRes.status()}`);
        }
        const type = iconRes.headers()["content-type"] ?? "";
        if (!type.includes("image/png")) {
          throw new Error(`${app.name} icon ${iconPath} had content-type ${type}`);
        }
      }
    });
  });

  Scenario(`${app.name} serves service worker with strict cache headers`, async ({ I }) => {
    await I.usePlaywrightTo(`verify ${app.name} /sw.js headers`, async ({ page }) => {
      const res = await page.request.get(`${app.url}/sw.js`);
      if (res.status() !== 200) {
        throw new Error(`${app.name} /sw.js returned ${res.status()}`);
      }
      const contentType = res.headers()["content-type"] ?? "";
      const cacheControl = res.headers()["cache-control"] ?? "";
      if (!contentType.includes("application/javascript")) {
        throw new Error(`unexpected /sw.js content-type: ${contentType}`);
      }
      if (!cacheControl.includes("no-store")) {
        throw new Error(`unexpected /sw.js cache-control: ${cacheControl}`);
      }
    });
  });

  Scenario(`${app.name} head tags and theme-color follow light and dark toggles`, async ({ I }) => {
    I.amOnPage(`${app.url}/login`);
    await I.usePlaywrightTo(`inspect ${app.name} PWA head tags`, async ({ page }) => {
      const meta = await page.evaluate(() => ({
        manifest: document.querySelector('link[rel="manifest"]')?.getAttribute("href"),
        viewport: document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "",
        apple: document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href"),
        themeColors: [...document.querySelectorAll('meta[name="theme-color"]')].map((el) =>
          el.getAttribute("content"),
        ),
      }));
      if (!meta.manifest) throw new Error("missing link[rel=manifest]");
      if (!meta.viewport.includes("viewport-fit=cover")) {
        throw new Error(`viewport missing viewport-fit=cover: ${meta.viewport}`);
      }
      if (!meta.apple) throw new Error("missing link[rel=apple-touch-icon]");
      if (meta.themeColors.length === 0) throw new Error("missing meta[name=theme-color]");

      const toggle = page.locator('[data-testid="boop-theme-toggle"]');
      await toggle.waitFor({ state: "visible", timeout: 10000 });
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll('meta[name="theme-color"]')].every(
            (el) => el.getAttribute("content")?.toUpperCase() === "#0B0914",
          ),
        undefined,
        { timeout: 10000 },
      );

      await toggle.click();
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll('meta[name="theme-color"]')].every(
            (el) => el.getAttribute("content")?.toUpperCase() === "#F8F7FC",
          ),
        undefined,
        { timeout: 10000 },
      );
    });
    I.seeNoConsoleErrors();
  });

  Scenario(`${app.name} renders standalone offline fallback`, async ({ I }) => {
    I.amOnPage(`${app.url}/offline`);
    I.see("You're offline");
    I.dontSeeElement("[data-boop-shell]");
    I.dontSeeElement('[data-testid="boop-topbar"]');
    I.seeNoConsoleErrors();
  });
}

Scenario("install banner appears on beforeinstallprompt and stays dismissed after reload", async ({ I }) => {
  await openTenant(I, { path: "/home" });

  await I.usePlaywrightTo("dispatch synthetic beforeinstallprompt event", async ({ page }) => {
    await page.evaluate(() => {
      const event = new Event("beforeinstallprompt", { cancelable: true });
      event.prompt = async () => {};
      event.userChoice = Promise.resolve({ outcome: "dismissed" });
      window.dispatchEvent(event);
    });
  });

  await seeElementVisible(I, '[data-testid="boop-pwa-install-banner"]');
  I.click('[data-testid="boop-pwa-install-dismiss"]');
  I.dontSeeElement('[data-testid="boop-pwa-install-banner"]');

  await openTenant(I, { path: "/home" });
  await I.usePlaywrightTo("re-dispatch beforeinstallprompt and confirm dismissal persisted", async ({ page }) => {
    await page.evaluate(() => {
      const event = new Event("beforeinstallprompt", { cancelable: true });
      event.prompt = async () => {};
      event.userChoice = Promise.resolve({ outcome: "dismissed" });
      window.dispatchEvent(event);
    });
    await page.waitForTimeout(300);
    const count = await page.locator('[data-testid="boop-pwa-install-banner"]').count();
    if (count !== 0) {
      throw new Error(`expected install banner to stay dismissed after reload, found ${count}`);
    }
  });
  I.seeNoConsoleErrors();
});

Scenario("drawer install card renders on Chromium even when opened after beforeinstallprompt", async ({ I }) => {
  I.resizeWindow(VIEWPORTS.phone.width, VIEWPORTS.phone.height);
  try {
    await openTenant(I, { path: "/home" });

    await I.usePlaywrightTo("dispatch beforeinstallprompt while drawer is closed", async ({ page }) => {
      await page.evaluate(() => {
        const event = new Event("beforeinstallprompt", { cancelable: true });
        event.prompt = async () => {};
        event.userChoice = Promise.resolve({ outcome: "dismissed" });
        window.dispatchEvent(event);
      });
    });

    await seeElementVisible(I, '[data-testid="boop-pwa-install-banner"]');
    I.click('[data-testid="boop-pwa-install-dismiss"]');
    I.dontSeeElement('[data-testid="boop-pwa-install-banner"]');

    I.click('[data-testid="boop-bottom-nav-menu"]');
    await seeElementVisible(I, '[data-testid="boop-pwa-install-card"]');
    I.see("Install", '[data-testid="boop-pwa-install-card"]');
    I.seeNoConsoleErrors();
  } finally {
    I.resizeWindow(VIEWPORTS.desktop.width, VIEWPORTS.desktop.height);
  }
});
