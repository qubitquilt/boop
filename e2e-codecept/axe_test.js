import { AXE_ROUTES, AXE_THEMES } from "./axe_helper.js";

/**
 * Rendered accessibility measurement on the tenant console.
 *
 * One scenario per covered route and theme. The route list lives in
 * `axe_helper.js` and grows only with routes that are green in both
 * themes; `I.checkAxeRoute` reuses the e2e suite's boot and mock
 * receiver, so the gate adds no server of its own.
 */
Feature("Axe rendered accessibility");

for (const route of AXE_ROUTES) {
  for (const theme of AXE_THEMES) {
    Scenario(`${route.name} has no axe violations in ${theme}`, async ({ I }) => {
      await I.checkAxeRoute(route, theme);
    });
  }
}
