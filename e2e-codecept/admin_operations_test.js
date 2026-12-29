import { clickUntilUrl, openAdmin, seeElementVisible, seeTextLoose } from "./support.js";

/**
 * Admin interactions the page-render sweep does not reach: the runs
 * filter controls, the metrics time-range explorer, feature-flag CRUD,
 * the tenant-detail tabs that are read-only mirrors, and the settings
 * index.
 *
 * Writes are observed through Playwright's route interception where the
 * mock deliberately does not persist (feature-flag rows), so the test
 * pins what the page sent without leaking state into later scenarios.
 */

/** Poll a Node-side value captured by a mockRoute handler. */
async function waitFor(I, predicate, label, timeoutMs = 10000) {
  await I.usePlaywrightTo(`wait for ${label}`, async () => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!predicate()) throw new Error(`timed out waiting for ${label}`);
  });
}

Feature("Admin runs filters");

Scenario("the status pill pushes the query and narrows the list", async ({ I }) => {
  await openAdmin(I, "/runs");
  I.waitForText("qubitquilt/boop#357", 20);

  await clickUntilUrl(
    I,
    '[data-testid="runs-status-failed"]',
    /\/runs\?status=failed$/,
  );
  await seeTextLoose(I, "higharc/product#23929");
  I.dontSee("qubitquilt/boop#357");
  I.seeNoConsoleErrors();
});

Scenario("the tenant select narrows server-side", async ({ I }) => {
  await openAdmin(I, "/runs");
  I.waitForText("qubitquilt/boop#357", 20);

  await I.click({ role: "combobox", name: "Tenant" });
  await I.click({ role: "option", name: "Acme Corp", exact: true });
  I.click({ role: "button", name: "Filter", exact: true });
  await I.usePlaywrightTo("wait for the tenant filter", async ({ page }) => {
    await page.waitForURL(/tenant=acme/, { timeout: 15000 });
  });
  await seeTextLoose(I, "qubitquilt/boop#357");
  I.dontSee("higharc/product#23929");
});

Scenario("the owner and repo fields narrow to the legacy run", async ({ I }) => {
  await openAdmin(I, "/runs");
  I.waitForText("qubitquilt/boop#357", 20);

  I.fillField('input[name="owner"]', "higharc");
  I.fillField('input[name="repo"]', "product");
  I.click({ role: "button", name: "Filter", exact: true });
  await I.usePlaywrightTo("wait for the owner filter", async ({ page }) => {
    await page.waitForURL(/owner=higharc/, { timeout: 15000 });
  });
  await seeTextLoose(I, "higharc/product#23929");
  I.dontSee("qubitquilt/boop#357");
  I.seeNoConsoleErrors();
});

Feature("Admin metrics explorer");

Scenario("the series range swaps the custom inputs for a preset", async ({ I }) => {
  await openAdmin(I, "/metrics/series");
  await seeTextLoose(I, "2 buckets · day");

  // The explorer starts in Custom mode, so both datetime inputs render.
  await I.usePlaywrightTo("custom mode starts with two inputs", async ({ page }) => {
    await page.waitForFunction(
      () => document.querySelectorAll('input[type="datetime-local"]').length === 2,
      { timeout: 15000 },
    );
  });

  I.click({ role: "button", name: "Today", exact: true });
  await I.usePlaywrightTo("the preset hides the inputs", async ({ page }) => {
    await page.waitForFunction(
      () => document.querySelectorAll('input[type="datetime-local"]').length === 0,
      { timeout: 15000 },
    );
  });

  I.click({ role: "button", name: "Custom", exact: true });
  await I.usePlaywrightTo("the custom inputs return", async ({ page }) => {
    await page.waitForFunction(
      () => document.querySelectorAll('input[type="datetime-local"]').length === 2,
      { timeout: 15000 },
    );
  });
  I.seeNoConsoleErrors();
});

Scenario("the errors deep dive renders the failure-class table", async ({ I }) => {
  await openAdmin(I, "/metrics/errors");
  await seeTextLoose(I, "Failure classes (30d)");
  await seeTextLoose(I, "json_parse_fail");
  await seeTextLoose(I, "How failed runs were classified");
  I.seeNoConsoleErrors();
});

Feature("Admin feature flags");

Scenario("the roll-up counts each key's assignments", async ({ I }) => {
  await openAdmin(I, "/settings/feature-flags");
  await seeTextLoose(I, "2 assignments");
  await seeTextLoose(I, "1 assignment");
  I.see("code_graph");
  I.see("not_a_runner_flag");
  I.seeNoConsoleErrors();
});

Scenario("the scope tag narrows the table, and clear restores it", async ({ I }) => {
  await openAdmin(I, "/settings/feature-flags");
  await seeTextLoose(I, "code_graph");

  I.click('[data-testid="boop-tag-acme/boop"]');
  await I.usePlaywrightTo("the repo override is the only row", async ({ page }) => {
    await page.waitForFunction(
      () => document.querySelectorAll("table tbody tr").length === 1,
      { timeout: 15000 },
    );
  });
  I.see("acme/boop");

  I.click('[data-testid="boop-tagfilter-clear"]');
  await I.usePlaywrightTo("all three rows return", async ({ page }) => {
    await page.waitForFunction(
      () => document.querySelectorAll("table tbody tr").length === 3,
      { timeout: 15000 },
    );
  });
});

Scenario("creating a flag requires the tenant and key, then reports the save", async ({ I }) => {
  await openAdmin(I, "/settings/feature-flags");
  await seeTextLoose(I, "code_graph");

  I.click({ role: "button", name: "Create / update", exact: true });
  await seeTextLoose(I, "tenant and flag key are required");

  I.fillField('input[placeholder="acme"]', "acme");
  I.fillField('input[placeholder="code_graph"]', "new_flag");
  I.click({ role: "button", name: "Create / update", exact: true });
  await seeTextLoose(I, "Saved new_flag for acme");
  I.seeNoConsoleErrors();
});

Scenario("a row toggle sends the row's enabled and rollout values", async ({ I }) => {
  await openAdmin(I, "/settings/feature-flags");
  await seeTextLoose(I, "code_graph");

  let put = null;
  I.mockRoute("**/api/admin/settings/flags/**", (route) => {
    if (route.request().method() === "PUT") {
      put = {
        url: route.request().url(),
        body: route.request().postDataJSON(),
      };
    }
    route.continue();
  });

  I.click({ role: "button", name: "Disable", exact: true });
  await waitFor(I, () => put !== null, "the flag PUT");

  if (!put.url.includes("/acme/code_graph")) {
    throw new Error(`PUT went to ${put.url}`);
  }
  if (put.body.enabled !== false || put.body.rollout_pct !== 100) {
    throw new Error(`PUT body is ${JSON.stringify(put.body)}`);
  }
  if ("repo_full_name" in put.body) {
    throw new Error("a tenant-wide toggle sent a repo override");
  }
});

Scenario("deleting a row confirms, then sends the DELETE", async ({ I }) => {
  await openAdmin(I, "/settings/feature-flags");
  await seeTextLoose(I, "code_graph");

  let deleted = null;
  I.mockRoute("**/api/admin/settings/flags/**", (route) => {
    if (route.request().method() === "DELETE") {
      deleted = route.request().url();
    }
    route.continue();
  });
  I.click({ role: "button", name: "Delete", exact: true });
  await seeTextLoose(I, "Delete feature flag override");
  I.click({ role: "button", name: "Delete flag", exact: true });
  await waitFor(I, () => deleted !== null, "the flag DELETE");
  if (!deleted.includes("/acme/code_graph")) {
    throw new Error(`DELETE went to ${deleted}`);
  }
  await seeTextLoose(I, "Deleted code_graph for tenant-wide");
  I.seeNoConsoleErrors();
});

Feature("Admin tenant detail mirrors");

Scenario("the secrets, billing, runs, and reports tabs render their slices", async ({ I }) => {
  await openAdmin(I, "/tenants/acme");

  I.click('[data-testid="boop-tab-secrets"]');
  await seeTextLoose(I, "Credentials & secrets");

  I.click('[data-testid="boop-tab-billing"]');
  await seeTextLoose(I, "Spend vs budget");
  I.see("Team");
  I.see("$400");
  // BOOP-383: the usage row shows the bare count, not "N of limit".
  await seeTextLoose(I, "Reviews today");
  I.see("7");
  I.see("$41.20 / $200.00");

  I.click('[data-testid="boop-tab-runs"]');
  await seeTextLoose(I, "The tenant's review jobs");
  await seeTextLoose(I, "run-staged-1");
  I.see("qubitquilt/boop#357");
  I.see("Completed");

  I.click('[data-testid="boop-tab-reports"]');
  await seeTextLoose(I, "claude-3-opus");
  I.click({ role: "button", name: "By skill", exact: true });
  await seeTextLoose(I, "deep");
  I.seeNoConsoleErrors();
});

Scenario("a missing tenant renders the load error, not a blank page", async ({ I }) => {
  const misses = new Set();
  await I.usePlaywrightTo("watch the missing-tenant 404s", async ({ page }) => {
    page.on("response", (res) => {
      if (res.status() === 404) misses.add(new URL(res.url()).pathname);
    });
  });
  await openAdmin(I, "/tenants/nope");
  await seeTextLoose(I, "Failed to load tenant summary");
  // OverviewTab fetches /kpis (and /runs) client-side; wait for the client
  // error to render so the response listener has observed the 404(s) before
  // asserting on misses.
  await seeTextLoose(I, "Failed to load KPIs");
  I.see("nope");
  await I.usePlaywrightTo("only the missing tenant endpoints 404", async () => {
    if (misses.size === 0) throw new Error("expected missing-tenant 404s");
    for (const path of misses) {
      if (!path.startsWith("/api/admin/tenants/nope")) {
        throw new Error(`unexpected 404: ${path}`);
      }
    }
  });
  // The tab fetches 404 by design; the path assertion above scopes them.
  I.seeNoConsoleErrors("Failed to load resource.*404");
});

Feature("Admin settings index");

Scenario("the settings index links to every platform surface", async ({ I }) => {
  await openAdmin(I, "/settings");
  await seeTextLoose(I, "Platform settings");
  for (const href of [
    "/settings/admins",
    "/settings/feature-flags",
    "/settings/secret-rotation",
    "/settings/persona-preview",
    "/retrospectives",
  ]) {
    await seeElementVisible(I, `a[href="${href}"]`);
  }

  await clickUntilUrl(
    I,
    'a[href="/settings/secret-rotation"]',
    /\/settings\/secret-rotation$/,
  );
  await seeTextLoose(I, "Rotation status for every secret");
  I.seeNoConsoleErrors();
});
