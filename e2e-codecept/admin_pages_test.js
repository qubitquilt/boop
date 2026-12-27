import {
  clickUntilText,
  clickUntilUrl,
  openAdmin,
  seeKpi,
  seeTextLoose,
  seeUrl,
} from "./support.js";

/**
 * The admin pages that were outside the original sweep: the tenant
 * detail surface, retrospectives, the platform settings trio, and the
 * content behind Metrics / Audit / Billing / Tenants.
 *
 * The assertions are about structure and fixture values, not styling;
 * the responsive and styling suites own the visual invariants.
 */

Feature("Admin tenant detail");
Scenario("the shell footer shows the mock receiver stamp", async ({ I }) => {
  await openAdmin(I, "/");
  I.waitForText("receiver 9.9.9-e2e (e2e0000)", 20);
  I.see("receiver 9.9.9-e2e (e2e0000)");
  I.seeNoConsoleErrors();
});

Scenario("the header renders the summary the row list promised", async ({ I }) => {
  await openAdmin(I, "/tenants/acme");
  I.waitForText("Acme Corp", 20);
  I.seeElement({ role: "link", name: "Tenants" });
  I.seeElement('[data-testid="tenant-status-active"]');
  // The plan line reads from the summary response, not the list row.
  await seeTextLoose(I, "Plan:");
  I.see("team");
  I.see("3 repos");
  I.see("boop-medium");
  I.dontSee("reviews/day");
  I.see("20 GB");
  I.seeNoConsoleErrors();
});

Scenario("the overview tab renders the KPI block and recent runs", async ({ I }) => {
  await openAdmin(I, "/tenants/acme");
  // The tab fetches its KPIs and runs on mount; the value anchored to
  // each card proves the resolved KPI block, not just any digit on the
  // page.
  await seeKpi(I, "Reviews today", "7");
  await seeKpi(I, "Success rate", "94%");
  await seeKpi(I, "Spend this month", "$41.20");
  await seeKpi(I, "Active members", "4");
  await seeTextLoose(I, "Recent runs");
  await seeTextLoose(I, "qubitquilt/boop#357");
  I.seeNoConsoleErrors();
});

Scenario("every tab loads its own slice without a document reload", async ({ I }) => {
  await openAdmin(I, "/tenants/acme");
  I.waitForElement("[data-boop-shell]", 30);
  await I.usePlaywrightTo("stamp the document", async ({ page }) => {
    await page.waitForTimeout(1000); // let hydration settle
    await page.evaluate(() => {
      window.__detailSpa = true;
    });
  });

  I.click('[data-testid="boop-tab-repos"]');
  await seeTextLoose(I, "Repositories");
  await seeTextLoose(I, "qubitquilt");
  I.see("boop-acme-qubitquilt-boop-pvc");

  I.click('[data-testid="boop-tab-members"]');
  await seeTextLoose(I, "Tenant members on this workspace");
  await seeTextLoose(I, "michaelruelas");
  await seeTextLoose(I, "pug-friend");
  I.see("admin");

  I.click('[data-testid="boop-tab-audit"]');
  await seeTextLoose(I, "Events scoped to this tenant");
  await seeTextLoose(I, "config.budget.update");
  await seeTextLoose(I, "secret.update");
  await seeTextLoose(I, "repo.add");

  await I.usePlaywrightTo("the stamp survived", async ({ page }) => {
    const kept = await page.evaluate(() => window.__detailSpa === true);
    if (!kept) throw new Error("a tab click did a full document load");
  });
  I.seeNoConsoleErrors();
});

Scenario("the config tab edits one field and demands an override reason", async ({ I }) => {
  await openAdmin(I, "/tenants/acme");
  // The tab handler mounts with hydration; a click on the SSR button
  // before that is dropped. Retry until the tab's own content is up.
  await clickUntilText(
    I,
    '[data-testid="boop-tab-config"]',
    "Pick a field to view + override",
  );

  // Every config field is a pill; switching one swaps the JSON editor.
  I.click({ role: "button", name: "budget", exact: true });
  const budgetDoc = await I.grabValueFrom("textarea");
  if (!budgetDoc.includes('"monthly_usd_cap": 200')) {
    throw new Error(`budget editor holds:\n${budgetDoc}`);
  }

  I.click({ role: "button", name: "Override budget", exact: true });
  await seeTextLoose(I, "A reason is required to submit an override.");
  I.fillField('input[type="text"]', "e2e override");
  I.click({ role: "button", name: "Override budget", exact: true });
  await seeTextLoose(I, "Saved — the override is audited");
  I.seeNoConsoleErrors();
});

Scenario("the danger zone gates pause and offboard behind confirmation", async ({ I }) => {
  await openAdmin(I, "/tenants/acme");
  await clickUntilText(
    I,
    '[data-testid="boop-tab-danger"]',
    "Pause / resume",
  );
  await seeTextLoose(I, "Type the tenant display name");

  await I.usePlaywrightTo("offboard is disabled until the name matches", async ({ page }) => {
    const offboard = page.getByRole("button", { name: "Offboard tenant" });
    if (!(await offboard.isDisabled())) throw new Error("Offboard is enabled with no name typed");
  });
  I.fillField('input[type="text"]', "Acme");
  await I.usePlaywrightTo("a partial name keeps it disabled", async ({ page }) => {
    const offboard = page.getByRole("button", { name: "Offboard tenant" });
    if (!(await offboard.isDisabled())) throw new Error("Offboard accepted a partial name");
  });
  I.fillField('input[type="text"]', "Acme Corp");
  await I.usePlaywrightTo("the exact name enables it", async ({ page }) => {
    const offboard = page.getByRole("button", { name: "Offboard tenant" });
    if (await offboard.isDisabled()) throw new Error("Offboard stayed disabled after the exact name");
  });

  I.click({ role: "button", name: "Pause tenant", exact: true });
  await seeTextLoose(I, "Pause tenant acme?");
  I.click({ role: "button", name: "Confirm", exact: true });
  await seeTextLoose(I, "Resume tenant");
});

Scenario("a tenant row opens its detail page", async ({ I }) => {
  await openAdmin(I, "/tenants");
  I.waitForText("Acme Corp", 15);
  await clickUntilUrl(I, 'a[href="/tenants/acme"]', /\/tenants\/acme$/);
  await seeUrl(I, /^\/tenants\/acme$/);
  await seeTextLoose(I, "Reviews today");
});

Feature("Admin retrospectives");

Scenario("the default view keeps stratum visible and hides population figures", async ({ I }) => {
  await openAdmin(I, "/retrospectives");
  await seeTextLoose(I, "Population figures are hidden for this unscoped read.");
  await seeTextLoose(I, "qubitquilt/boop#233");

  // Stratum is the leftmost column: both sampled rows must identify
  // which stratum picked them.
  I.see("baseline");
  I.see("run_failed");
  I.see("higharc/product#23929");
  I.see("11 / 3 / 2");
  I.see("$0.0410");
  I.see("z-ai/glm-5.3-flash");
  I.seeNoConsoleErrors();
});

Scenario("a stratum chip narrows the runs list", async ({ I }) => {
  await openAdmin(I, "/retrospectives");
  I.waitForText("qubitquilt/boop#233", 20);

  I.click({ role: "button", name: "baseline (12)", exact: true });
  await seeTextLoose(I, "Population figures are hidden: baseline is over-sampled.");
  await I.usePlaywrightTo("the other stratum's row is gone", async ({ page }) => {
    await page
      .getByText("higharc/product#23929")
      .waitFor({ state: "detached", timeout: 15000 });
  });
  I.see("qubitquilt/boop#233");
});

Scenario("the patterns tab rolls up signatures and links one back to Runs", async ({ I }) => {
  await openAdmin(I, "/retrospectives");
  I.waitForText("qubitquilt/boop#233", 20);

  I.click({ role: "tab", name: "Patterns", exact: true });
  await seeTextLoose(I, "kill-filter.over-reject.no-anchor");
  I.see("kill_filter");
  I.see("9 of 34 rejected findings had no path:line anchor");

  I.click({
    role: "button",
    name: "kill-filter.over-reject.no-anchor",
    exact: true,
  });
  await seeTextLoose(
    I,
    "Filtered to the retrospectives with observations, the ones that can carry kill-filter.over-reject.no-anchor.",
  );
  // Only rows with observations survive the filter. The narrow is by
  // observation count, not by signature: the Runs payload carries no
  // signature mapping.
  await I.usePlaywrightTo("the unobserved row is gone", async ({ page }) => {
    await page
      .getByText("higharc/product#23929")
      .waitFor({ state: "detached", timeout: 15000 });
  });
});

Scenario("the stratum-health tab breaks out statuses per stratum", async ({ I }) => {
  await openAdmin(I, "/retrospectives");
  I.waitForText("qubitquilt/boop#233", 20);

  I.click({ role: "tab", name: "Stratum health", exact: true });
  await seeTextLoose(I, "Where the retrospective's own reliability shows up");
  I.see("baseline");
  I.see("run_failed");
  I.see("$0.0410");
  I.see("91s");
  I.seeNoConsoleErrors();
});

Feature("Admin platform settings");

Scenario("the admin list identifies rows and keeps the sign-in warning", async ({ I }) => {
  await openAdmin(I, "/settings/admins");
  await seeTextLoose(I, "Legacy directory — GitHub org ownership controls real sign-in access");
  await seeTextLoose(I, "Michael Ruelas");
  I.see("michael@qubitquilt.dev");
  await seeTextLoose(I, "(keyed on email)");
  I.seeElement({ role: "button", name: "Revoke" });
  I.dontSee("No rows.");

  I.fillField('input[placeholder="GitHub user id"]', "7777");
  I.fillField('input[type="email"]', "new-admin@qubitquilt.dev");
  // The display-name Input carries neither a type nor a placeholder.
  I.fillField('input:not([type]):not([placeholder])', "New Admin");
  I.click({ role: "button", name: "Add list entry", exact: true });
  await seeTextLoose(I, "List entry added. Sign-in access still needs org ownership on GitHub.");
  I.seeNoConsoleErrors();
});

Scenario("secret rotation distinguishes configured from missing", async ({ I }) => {
  await openAdmin(I, "/settings/secret-rotation");
  await seeTextLoose(I, "Rotation status for every secret the receiver boots with");
  I.see("BOOP_SESSION_JWT_SECRET");
  I.see("ab12cd34ef56");
  I.see("openbao");
  I.see("BOOP_OPENROUTER_API_KEY");
  I.see("Missing");
  await seeTextLoose(I, "unknown (env-stamped)");
  I.seeNoConsoleErrors();
});

Scenario("the persona preview renders the receiver's finding", async ({ I }) => {
  await openAdmin(I, "/settings/persona-preview");
  await seeTextLoose(I, "Compose a fake walkthrough");
  // Personas load into the select; the first is selected automatically.
  // The picker is the Radix Select (role=combobox), so a native
  // `select option` query no longer applies: the trigger renders the
  // chosen persona's name once the list arrives.
  await I.usePlaywrightTo("the persona picker is populated", async ({ page }) => {
    await page.waitForFunction(
      () => (document.querySelector("#preview-persona")?.textContent ?? "").trim().length > 0,
      { timeout: 15000 },
    );
  });

  I.fillField("textarea", "Adjusted the batch window.");
  I.click({ role: "button", name: "Preview finding", exact: true });
  await seeTextLoose(I, "Blocking: the loop skips the last element");
  I.see("high @ src/example.ts:9");
  await seeTextLoose(I, "The window ends one short");
  I.seeNoConsoleErrors();
});

Feature("Admin metrics, audit, and billing");

Scenario("the metrics page renders every section from real fixtures", async ({ I }) => {
  await openAdmin(I, "/metrics");
  await seeKpi(I, "Active tenants", "4");
  await seeKpi(I, "Runs today", "12");
  await seeKpi(I, "Success rate", "92%");
  await seeKpi(I, "Cost today", "$3.40");
  await seeKpi(I, "MRR", "$400");
  await seeTextLoose(I, "Error budget");
  await I.usePlaywrightTo("the error budget caption is 74%", async ({ page }) => {
    const text = (await page.getByTestId("error-budget-caption").innerText()).trim();
    if (!text.startsWith("74%")) {
      throw new Error(`error budget caption is "${text}"`);
    }
  });
  await seeTextLoose(I, "Runs per day");
  await seeTextLoose(I, "Model mix (30d)");
  I.see("claude-3-opus");
  await seeTextLoose(I, "Per-tenant leaderboard (30d)");
  I.see("Acme Corp");
  I.dontSee("Failed to load");
  I.seeNoConsoleErrors();
});

Scenario("the audit filter narrows the platform log", async ({ I }) => {
  await openAdmin(I, "/audit");
  await seeTextLoose(I, "2 events");
  I.see("flag.update");
  I.see("tenant.pause");
  I.see("admin:9001");

  // The page is a Server Component (the events are SSR'd), so its text
  // is visible before React hydrates. Typing into the uncontrolled input
  // first leaves a DOM value the server markup never had, and React logs
  // a hydration warning. Let hydration finish before the fill.
  await I.usePlaywrightTo("let the audit form hydrate", async ({ page }) => {
    await page.waitForTimeout(1000);
  });
  I.fillField('input[name="action"]', "tenant.pause");
  I.click({ role: "button", name: "Filter", exact: true });
  await seeTextLoose(I, "1 events");
  I.see("tenant.pause");
  I.dontSee("flag.update");
  I.seeNoConsoleErrors();
});

Scenario("the billing table shows plan, usage, and spend", async ({ I }) => {
  await openAdmin(I, "/billing");
  I.waitForText("Acme Corp", 15);
  I.see("Team");
  I.see("$400");
  // seeTextLoose, not I.see: the DataTable header is visually
  // uppercased via CSS, and I.see matches innerText.
  await seeTextLoose(I, "Reviews today");
  I.see("7");
  I.see("500");
  I.see("$41.20");
  I.dontSee("No billing rows.");
  I.seeNoConsoleErrors();
});
