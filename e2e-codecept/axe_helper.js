import Helper from "@codeceptjs/helper";
import axe from "axe-core";

import {
  awaitHydration,
  gotoTolerant,
  mintTenantToken,
  SURFACES,
} from "./support.js";

/**
 * Rendered accessibility measurement (axe-core) for the tenant console.
 *
 * The existing a11y gate measures the shared primitives in a generated
 * harness. This gate measures the assembled pages the mock receiver
 * serves, in both themes, through the same dev server the e2e suite
 * already boots — no second server, no second browser install.
 *
 * `AXE_ROUTES` is the explicit covered-route list. It grows only with
 * green routes: a route joins here after axe is clean on it in both
 * themes, and a regression on any listed route fails the suite with the
 * rule id, impact, and DOM targets. The settings tree stays out until
 * its known findings are closed.
 */
export const AXE_THEMES = ["dark", "light"];

export const AXE_ROUTES = [
  { name: "home", path: "/t/acme/home", authed: true },
  { name: "runs", path: "/t/acme/runs", authed: true },
  { name: "prs", path: "/t/acme/prs", authed: true },
  { name: "reports", path: "/t/acme/reports", authed: true },
  { name: "audit", path: "/t/acme/audit", authed: true },
  { name: "billing", path: "/t/acme/billing", authed: true },
  { name: "login", path: "/login", authed: false },
  { name: "signup", path: "/signup", authed: false },
  { name: "signup/done", path: "/signup/done", authed: false },
];

/** WCAG 2.0/2.1 A and AA rules — the rendered contrast and structure floor. */
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

function formatViolations(violations) {
  return violations
    .map((v) => {
      const nodes = v.nodes.map((n) => {
        const target = n.target.join(" ");
        const summary = n.failureSummary ? ` — ${n.failureSummary.replace(/\n/g, " ")}` : "";
        return `      ${target}${summary}\n        html: ${n.html}`;
      });
      return `  ${v.id} (${v.impact}): ${v.help}\n${nodes.join("\n")}`;
    })
    .join("\n");
}

export default class Axe extends Helper {
  /**
   * Run axe on `route.path` with `theme` active (the `next-themes` class on
   * `<html>`) and fail the scenario on any WCAG A/AA violation.
   */
  async checkAxeRoute(route, theme) {
    const playwright = this.helpers?.Playwright;
    const page = playwright?.page;
    if (!playwright || !page) {
      throw new Error("Axe helper needs the Playwright helper's active page");
    }
    if (!AXE_THEMES.includes(theme)) {
      throw new Error(`unknown axe theme "${theme}"`);
    }

    // next-themes reads localStorage before painting; an init script sets
    // the preference before its blocking script runs, so the requested
    // theme is active on the very first frame of every route.
    await page.addInitScript((chosen) => {
      localStorage.setItem("theme", chosen);
    }, theme);

    if (route.authed) {
      await playwright.setCookie({
        name: "boop_session",
        value: await mintTenantToken({ slug: "acme" }),
        domain: "localhost",
        path: "/",
      });
    }

    const url = `${SURFACES.tenant}${route.path}`;
    await gotoTolerant(playwright, url);
    await awaitHydration(playwright, "tenant");

    const applied = await page.evaluate(() => ({
      cls: document.documentElement.className,
      bg: getComputedStyle(document.documentElement).getPropertyValue("--boop-bg").trim(),
    }));
    const isDark = applied.cls.split(/\s+/).includes("dark");
    if ((theme === "dark") !== isDark) {
      throw new Error(
        `${route.name}: asked for the ${theme} theme, but <html> class is "${applied.cls}"`,
      );
    }
    if (!applied.bg) {
      throw new Error(`${route.name}: --boop-bg is empty in the ${theme} theme`);
    }

    await page.addScriptTag({ content: axe.source });
    const results = await page.evaluate(async (tags) => {
      const run = window.axe?.run;
      if (typeof run !== "function") return null;
      return run(document, { runOnly: { type: "tag", values: tags } });
    }, AXE_TAGS);
    if (!results || results.testEngine?.name !== "axe-core") {
      throw new Error(`${route.name}: axe-core did not run in the ${theme} theme`);
    }

    if (results.violations.length > 0) {
      throw new Error(
        `${results.violations.length} axe violation(s) on ${route.name} in the ${theme} theme:\n` +
          formatViolations(results.violations),
      );
    }
  }
}
