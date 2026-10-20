import { SURFACES } from "./support.js";

/**
 * Styling — a port of e2e/00-styling.spec.ts.
 *
 * Every assertion fails on an unstyled page: the tokens must resolve,
 * the stylesheet must load, and the canvas must be painted. A `decide`
 * statement states the intent on top of the exact checks.
 *
 * BOOP-419 added the second scenario. The rebrand landed two themes,
 * and a theme that only works in the default one is a theme that does
 * not work — the light theme is where a contrast regression hides,
 * because the light palette is the one that was measured, not the one
 * that was inherited.
 */

const SURFACES_UNDER_TEST = [
  ["public site", SURFACES.site, "/"],
  ["admin console", SURFACES.admin, "/login"],
  ["tenant console", SURFACES.tenant, "/login"],
];

Feature("Styling");

for (const [name, url, pagePath] of SURFACES_UNDER_TEST) {
  Scenario(`${name} renders styled`, async ({ I }) => {
    const failed = [];
    await I.usePlaywrightTo("watch stylesheet requests", async ({ page }) => {
      page.on("response", (res) => {
        if (res.url().includes("/_next/static/css/") && res.status() >= 400) {
          failed.push(`${res.status()} ${res.url()}`);
        }
      });
    });

    I.amOnPage(`${url}${pagePath}`);
    await I.usePlaywrightTo("settle the load", async ({ page }) => {
      await page.waitForLoadState("load");
    });

    if (failed.length) throw new Error(`stylesheet request failed: ${failed.join(", ")}`);

    // The token custom properties resolve to real values.
    await I.usePlaywrightTo("read the tokens", async ({ page }) => {
      const tokens = await page.evaluate(() => {
        const s = getComputedStyle(document.documentElement);
        const body = getComputedStyle(document.body);
        return {
          bg: s.getPropertyValue("--boop-bg").trim(),
          fg: s.getPropertyValue("--boop-fg").trim(),
          fontSize: s.getPropertyValue("--boop-font-size").trim(),
          fontUi: s.getPropertyValue("--boop-font-ui").trim(),
          family: body.fontFamily,
          size: Number.parseFloat(body.fontSize),
          background: body.backgroundColor,
        };
      });
      if (!tokens.bg) throw new Error("--boop-bg undefined: tokens.css did not load");
      if (!tokens.fg) throw new Error("--boop-fg undefined");
      if (!tokens.fontSize) throw new Error("--boop-font-size undefined");
      if (!tokens.fontUi) throw new Error("--boop-font-ui undefined");
      // next/font self-hosts Atkinson Hyperlegible Next; the resolved
      // family names it.
      if (!tokens.family.includes("Atkinson Hyperlegible")) {
        throw new Error(`body font is not Atkinson Hyperlegible: ${tokens.family}`);
      }
      if (tokens.family.includes("Times")) throw new Error("body fell back to Times");
      if (!(tokens.size >= 13)) throw new Error(`body font size too small: ${tokens.size}`);
      // The dark theme is the default (#0B0914). White or transparent
      // means the tokens never applied.
      if (tokens.background === "rgba(0, 0, 0, 0)") throw new Error("body background is transparent");
      if (tokens.background === "rgb(255, 255, 255)") throw new Error("body background is white");
    });

    I.decide([
      "the page is styled with the dark theme",
      "the body text uses Atkinson Hyperlegible",
    ]);

    // A declaration the browser drops leaves no trace: the page
    // still renders, one element just loses its fill. The primary
    // CTA is the one element that must never be transparent.
    if (name === "public site") {
      await I.usePlaywrightTo("the primary CTA paints", async ({ page }) => {
        const fill = await page
          .locator("a.btn.btn-dark")
          .first()
          .evaluate((el) => {
            const cs = getComputedStyle(el);
            return {
              image: cs.backgroundImage,
              color: cs.backgroundColor,
            };
          });
        const painted =
          fill.image !== "none" ||
          !/rgba\(0,\s*0,\s*0,\s*0\)/.test(fill.color);
        if (!painted) {
          throw new Error(`the primary CTA has no fill: ${JSON.stringify(fill)}`);
        }
      });
    }

    I.seeNoConsoleErrors();
  });

  Scenario(`${name} switches to the light theme`, async ({ I }) => {
    I.amOnPage(`${url}${pagePath}`);
    await I.usePlaywrightTo("settle the load", async ({ page }) => {
      await page.waitForLoadState("load");
    });

    // The theme class lands on <html> — that is where next-themes
    // puts it, and where the .dark token block overrides :root.
    const before = await I.usePlaywrightTo("read the theme", async ({ page }) => {
      return page.evaluate(() => ({
        cls: document.documentElement.className,
        bg: getComputedStyle(document.documentElement).getPropertyValue("--boop-bg").trim(),
        // A token that differs per theme. A colour token resolves in
        // both themes, so reading one cannot tell a theme that is
        // missing half its tokens from a theme that is complete.
        shadow: getComputedStyle(document.documentElement)
          .getPropertyValue("--boop-shadow-md")
          .trim(),
        gradient: getComputedStyle(document.documentElement)
          .getPropertyValue("--boop-gradient-card")
          .trim(),
      }));
    });
    if (!before.cls.includes("dark")) {
      throw new Error(`the default theme is not dark: "${before.cls}"`);
    }
    if (!before.bg) throw new Error("--boop-bg is empty in the dark theme");
    if (!before.shadow) throw new Error("--boop-shadow-md is empty in the dark theme");
    if (!before.gradient) throw new Error("--boop-gradient-card is empty in the dark theme");

    // Click the toggle and wait for the class to change.
    await I.usePlaywrightTo("flip the theme", async ({ page }) => {
      const toggle = page.locator('[data-testid="boop-theme-toggle"]');
      await toggle.waitFor({ state: "visible", timeout: 10000 });
      await toggle.click();
      await page.waitForFunction(
        () => !document.documentElement.className.includes("dark"),
        undefined,
        { timeout: 10000 },
      );
    });

    const after = await I.usePlaywrightTo("read the light theme", async ({ page }) => {
      return page.evaluate(() => ({
        cls: document.documentElement.className,
        bg: getComputedStyle(document.documentElement).getPropertyValue("--boop-bg").trim(),
        shadow: getComputedStyle(document.documentElement)
          .getPropertyValue("--boop-shadow-md")
          .trim(),
        gradient: getComputedStyle(document.documentElement)
          .getPropertyValue("--boop-gradient-card")
          .trim(),
        body: getComputedStyle(document.body).backgroundColor,
      }));
    });
    if (after.cls.includes("dark")) {
      throw new Error(`the theme did not switch: "${after.cls}"`);
    }
    if (!after.bg) throw new Error("--boop-bg is empty in the light theme");
    if (after.bg === before.bg) {
      throw new Error(`the light theme resolved to the same background: ${after.bg}`);
    }
    // The light theme has its own shadow and its own gradient. A
    // token that is only declared in the dark block is undefined
    // here, and the element that reads it renders with no shadow and
    // no gradient at all.
    if (!after.shadow) throw new Error("--boop-shadow-md is empty in the light theme");
    if (!after.gradient) throw new Error("--boop-gradient-card is empty in the light theme");
    if (after.shadow === before.shadow) {
      throw new Error(`the shadow did not follow the theme: ${after.shadow}`);
    }
    if (after.gradient === before.gradient) {
      throw new Error(`the card gradient did not follow the theme: ${after.gradient}`);
    }
    // The light canvas is #F8F7FC, so the body paints light. A
    // transparent body means the token did not reach it.
    if (after.body === "rgba(0, 0, 0, 0)") {
      throw new Error("the body background is transparent in the light theme");
    }

    // The choice has to survive a reload. A theme that resets on
    // every navigation is a setting, not a preference.
    await I.usePlaywrightTo("reload and read the theme back", async ({ page }) => {
      await page.reload({ waitUntil: "load" });
      await page.waitForFunction(
        () => !document.documentElement.className.includes("dark"),
        undefined,
        { timeout: 10000 },
      );
    });

    const reloaded = await I.usePlaywrightTo("read the reloaded theme", async ({ page }) => {
      return page.evaluate(() => ({
        cls: document.documentElement.className,
        bg: getComputedStyle(document.documentElement).getPropertyValue("--boop-bg").trim(),
      }));
    });
    if (reloaded.cls.includes("dark")) {
      throw new Error(`the light theme did not survive the reload: "${reloaded.cls}"`);
    }
    if (reloaded.bg !== after.bg) {
      throw new Error(
        `the background changed across the reload: ${after.bg} -> ${reloaded.bg}`,
      );
    }

    I.decide([
      "the page switches to the light theme",
      "the light canvas paints",
      "the choice survives a reload",
    ]);

    I.seeNoConsoleErrors();
  });
}
