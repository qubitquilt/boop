import Helper from "@codeceptjs/helper";
import axe from "axe-core";

import {
  awaitHydration,
  gotoTolerant,
  signInTenantOn,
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
  { name: "home", path: "/t/acme/home" },
  { name: "runs", path: "/t/acme/runs" },
  { name: "prs", path: "/t/acme/prs" },
  { name: "reports", path: "/t/acme/reports" },
  { name: "audit", path: "/t/acme/audit" },
  { name: "billing", path: "/t/acme/billing" },
  { name: "login", path: "/login" },
  { name: "signup", path: "/signup" },
  { name: "signup/done", path: "/signup/done" },
];

/** Tenant-scoped routes carry the workspace slug that mints their session. */
const TENANT_ROUTE = /^\/t\/([^/]+)\//;

/** WCAG 2.0/2.1 A and AA rules — the rendered contrast and structure floor. */
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

/**
 * Returns true when `htmlClass` contains the "dark" theme class.
 * Uses token split to avoid substring false positives (e.g. "darkness").
 */
function hasDarkClass(htmlClass) {
  return htmlClass.split(/\s+/).includes("dark");
}

// Playwright's `waitForFunction` evaluates a stringified function in the
// page context without capturing Node-side closures, so the wait reuses
// the single predicate via its source text.
const HAS_DARK_CLASS_EXPR = `(${hasDarkClass.toString()})(document.documentElement.className)`;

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

    const tenant = TENANT_ROUTE.exec(route.path);
    if (tenant?.[1]) {
      await signInTenantOn(playwright, decodeURIComponent(tenant[1]));
    }

    const url = `${SURFACES.tenant}${route.path}`;
    await gotoTolerant(playwright, url);
    await awaitHydration(playwright, "tenant");

    // A mis-specified or unauthorized route must never measure /login and
    // pass by luck; the settled pathname is part of the contract.
    const settledPath = new URL(page.url()).pathname;
    if (settledPath !== route.path) {
      throw new Error(
        `${route.name}: expected to land on ${route.path}, settled on ${settledPath}`,
      );
    }

    // Use the app's own toggle to reach the requested theme, so a
    // regression in the toggle or its next-themes wiring fails the
    // gate rather than being bypassed by a pre-loaded localStorage
    // value. Persistence across reload is verified separately by the
    // styling test; this gate covers the rendered contrast floor.
    const htmlClass = await page.evaluate(() => document.documentElement.className);
    if ((theme === "dark") !== hasDarkClass(htmlClass)) {
      const toggle = page.locator('[data-testid="boop-theme-toggle"]');
      let timeoutErr;
      try {
        await toggle.waitFor({ state: "visible", timeout: 10000 });
        await toggle.click();
        await page.waitForFunction(
          `${HAS_DARK_CLASS_EXPR} === ${theme === "dark"}`,
          undefined,
          { timeout: 10000 },
        );
      } catch (err) {
        timeoutErr = err;
      }
      if (timeoutErr) {
        throw new Error(
          `${route.name}: toggle or class flip timed out in the ${theme} theme: ${timeoutErr.message}`,
        );
      }
    }

    const observed = await page.evaluate(() => ({
      htmlClass: document.documentElement.className,
      bgTokenValue: getComputedStyle(document.documentElement)
        .getPropertyValue("--boop-bg")
        .trim(),
    }));
    const isDark = hasDarkClass(observed.htmlClass);
    if ((theme === "dark") !== isDark) {
      throw new Error(
        `${route.name}: asked for the ${theme} theme, but <html> class is "${observed.htmlClass}"`,
      );
    }
    if (!observed.bgTokenValue) {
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
