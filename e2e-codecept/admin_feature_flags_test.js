import { openAdmin } from "./support.js";

/**
 * The admin feature-flags page (BOOP-354) — a port of
 * e2e/45-admin-feature-flags.spec.ts. The identity columns are the
 * point: a table whose columns were turned into filters would render
 * anonymous rows.
 */

Feature("Admin feature flags");

Scenario("the assignments table identifies every row", async ({ I }) => {
  await openAdmin(I, "/settings/feature-flags");

  I.seeElement("table");
  I.seeElement({ role: "columnheader", name: "Tenant" });
  I.seeElement({ role: "columnheader", name: "Scope" });
  I.seeElement({ role: "columnheader", name: "Flag" });

  // Headers render from the column definitions; rows arrive with the
  // fetch, and the page re-renders once more after its load. Wait for
  // the stable three-row state before counting scopes.
  await I.usePlaywrightTo("the three assignment rows load", async ({ page }) => {
    await page.waitForFunction(
      () => document.querySelectorAll("table tbody tr").length === 3,
      { timeout: 15000 },
    );
    const scopes = await page
      .locator("tbody td")
      .filter({ hasText: "tenant-wide" })
      .count();
    if (scopes !== 2) {
      throw new Error(`expected 2 tenant-wide scopes, found ${scopes}`);
    }
  });
  I.see("acme/boop");
  I.see("code_graph");
  I.see("not_a_runner_flag");
  I.see("unknown");

  I.decide([
    "the feature-flag table identifies each row by tenant, scope, and flag",
    "a flag key the runner does not recognise is marked as unknown",
  ]);

  I.seeNoConsoleErrors();
});
