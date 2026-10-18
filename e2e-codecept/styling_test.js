import { SURFACES } from "./support.js";

/**
 * Styling — a port of e2e/00-styling.spec.ts.
 *
 * Every assertion fails on an unstyled page: the tokens must resolve,
 * the stylesheet must load, and the dark canvas must be painted. A
 * `decide` statement states the intent on top of the exact checks.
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
      // next/font self-hosts Inter; the resolved family names it.
      if (!tokens.family.includes("Inter")) throw new Error(`body font is not Inter: ${tokens.family}`);
      if (tokens.family.includes("Times")) throw new Error("body fell back to Times");
      if (!(tokens.size >= 13)) throw new Error(`body font size too small: ${tokens.size}`);
      // #111113 => rgb(17, 17, 19). White/transparent means tokens never applied.
      if (tokens.background === "rgba(0, 0, 0, 0)") throw new Error("body background is transparent");
      if (tokens.background === "rgb(255, 255, 255)") throw new Error("body background is white");
    });

    I.decide([
      "the page is styled with the dark theme",
      "the body text uses a sans-serif typeface",
    ]);

    I.seeNoConsoleErrors();
  });
}
