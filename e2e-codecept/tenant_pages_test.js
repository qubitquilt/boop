import { openTenant, seeKpi, seeTextLoose, SURFACES } from "./support.js";

/**
 * The tenant pages outside the settings tree: the dashboard, billing,
 * reports, audit, the PR feed, and every run-detail tab.
 *
 * The PR and audit filters are exercised because the mock narrows on
 * the same query the page sends — a filter that never reaches the
 * receiver would otherwise pass against a static list.
 */

Feature("Tenant dashboard");

Scenario("the KPI cards and the recent-runs table render fixture values", async ({ I }) => {
  await openTenant(I, { path: "/home" });
  await seeKpi(I, "Reviews today", "7");
  await seeKpi(I, "Cost this month", "$41.20");
  I.see("$200.00 budget");
  I.see("21% of $200.00 budget");
  await seeKpi(I, "Active members", "4");

  await seeTextLoose(I, "Recent reviews");
  I.seeElement('a[href="/t/acme/runs/run-99"]');
  I.see("qubitquilt/boop#357");
  I.see("$0.42");
  I.see("5m 0s");
  I.seeNoConsoleErrors();
});

Feature("Tenant billing");

Scenario("the plan, limits, usage meters, and the invoice stub render", async ({ I }) => {
  await openTenant(I, { path: "/billing" });
  await seeTextLoose(I, "Plan: team");
  I.see("Medium");
  I.see("20 GB");
  I.dontSee("Daily review limit");
  I.see("500");

  await seeTextLoose(I, "Usage this month");
  I.see("4 active members");
  I.see("$41.20 / $200.00");
  I.see("Reviews today");
  I.see("7");

  await seeTextLoose(I, "Invoices");
  await seeTextLoose(I, "No invoices to show");
  I.seeNoConsoleErrors();
});

Feature("Tenant reports");

Scenario("each dimension fetches its own series", async ({ I }) => {
  await openTenant(I, { path: "/reports" });
  await seeTextLoose(I, "By model");
  await seeTextLoose(I, "1 bucket in range");
  I.see("claude-3-opus");
  await seeTextLoose(I, "cost across range: $4.20");

  I.click({ role: "radio", name: "By skill", exact: true });
  await seeTextLoose(I, "deep");
  await I.usePlaywrightTo("wait for the skill series", async ({ page }) => {
    await page.getByText("deep", { exact: true }).first().waitFor({ timeout: 15000 });
  });

  I.click({ role: "radio", name: "By user", exact: true });
  await I.usePlaywrightTo("wait for the user series", async ({ page }) => {
    await page
      .getByText("michaelruelas", { exact: true })
      .first()
      .waitFor({ timeout: 15000 });
  });

  I.click({ role: "radio", name: "By repo", exact: true });
  await I.usePlaywrightTo("wait for the repo series", async ({ page }) => {
    await page
      .getByText("qubitquilt/boop", { exact: true })
      .first()
      .waitFor({ timeout: 15000 });
  });
  I.seeNoConsoleErrors();
});

Feature("Tenant audit");

Scenario("the trail renders and the action filter narrows it", async ({ I }) => {
  await openTenant(I, { path: "/audit" });
  await seeTextLoose(I, "3 total");
  I.see("config.budget.update");
  I.see("secret.update");
  I.see("repo.add");
  I.see("user:4242");
  I.see("qubitquilt/boop");

  I.fillField('input[placeholder="action (exact, e.g. repo.add)"]', "repo.add");
  await seeTextLoose(I, "1 total");
  await I.usePlaywrightTo("the other actions are gone", async ({ page }) => {
    await page
      .getByText("config.budget.update")
      .waitFor({ state: "detached", timeout: 10000 });
  });
  I.see("repo.add");
  I.seeNoConsoleErrors();
});

Feature("Tenant PR feed");

Scenario("a tracked PR renders with its review state and trigger", async ({ I }) => {
  await openTenant(I, { path: "/prs" });
  await seeTextLoose(I, "1 total");
  I.see("qubitquilt/boop#357");
  I.see("michaelruelas");
  I.see("Reviewed");
  I.seeElement({ role: "button", name: "Review now", exact: true });
  I.seeNoConsoleErrors();
});

Scenario("the status filter narrows the feed", async ({ I }) => {
  await openTenant(I, { path: "/prs" });
  await seeTextLoose(I, "1 total");

  await I.usePlaywrightTo("filter to failed reviews", async ({ page }) => {
    await page.getByRole("combobox", { name: "Filter by review status" }).click();
    await page.getByRole("option", { name: "Failed" }).click();
  });
  await seeTextLoose(I, "0 total");
  I.dontSee("qubitquilt/boop#357");

  await I.usePlaywrightTo("filter back to reviewed", async ({ page }) => {
    await page.getByRole("combobox", { name: "Filter by review status" }).click();
    await page.getByRole("option", { name: "Reviewed", exact: true }).click();
  });
  await seeTextLoose(I, "1 total");
  I.see("qubitquilt/boop#357");
});

Scenario("Review now queues a run and links to it", async ({ I }) => {
  await openTenant(I, { path: "/prs" });
  I.waitForText("qubitquilt/boop#357", 20);
  I.click({ role: "button", name: "Review now", exact: true });
  await seeTextLoose(I, "Review queued (queued)");
  I.seeElement('a[href="/t/acme/runs/run-pr-review-1"]');
  I.seeNoConsoleErrors();
});

Scenario("a duplicate 409 keeps the View run link", async ({ I }) => {
  await openTenant(I, { path: "/prs" });
  await I.usePlaywrightTo("mock a duplicate trigger", async ({ page }) => {
    await page.route("**/api/tenants/acme/prs/qubitquilt/boop/357/review", (route) =>
      route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ status: "duplicate", run_id: "run-99" }),
      }),
    );
  });
  I.waitForText("qubitquilt/boop#357", 20);
  I.click({ role: "button", name: "Review now", exact: true });
  await seeTextLoose(I, "This commit is already queued or reviewed.");
  I.seeElement('a[href="/t/acme/runs/run-99"]');
  // The mocked 409 is the expected response; the browser logs it as a
  // failed resource, the same way the 404 admin test filters its miss.
  I.seeNoConsoleErrors("Failed to load resource.*409");
});

Feature("Tenant runs feed");

Scenario("the runs status filter lists the badge labels", async ({ I }) => {
  await openTenant(I, { path: "/runs" });
  await I.usePlaywrightTo("inspect the run status filter", async ({ page }) => {
    await page.getByRole("combobox", { name: "Filter by status" }).click();
    for (const label of ["Pending", "Running", "Completed", "Failed", "Canceled"]) {
      await page.getByRole("option", { name: label, exact: true }).waitFor();
    }
  });
  await seeTextLoose(I, "1 total");
  I.see("Add the PR entity wave");
  I.seeNoConsoleErrors();
});

Feature("Tenant run detail");

Scenario("the summary tab names the PR and links to the GitHub thread", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99" });
  await seeTextLoose(I, "Review summary");
  await seeTextLoose(I, "Derived from this run's findings");
  I.seeElement(
    'a[href="https://github.com/qubitquilt/boop/pull/357"]',
  );
  I.see("qubitquilt/boop#357");
  I.seeNoConsoleErrors();
});

Scenario("the stages tab lists the run's stages with their outcome", async ({ I }) => {
  // BOOP-375: the tenant console draws the stage list with the same
  // component the admin console uses, so the two surfaces match.
  await openTenant(I, { path: "/runs/run-99?tab=stages" });
  I.waitForElement('[data-testid="stage-timeline"]', 20);
  I.seeElement('[data-testid="stage-row-handshake"]');
  I.seeElement('[data-testid="stage-row-fetch"]');
  I.seeElement('[data-testid="stage-row-sniff"]');
  // A sub-stage carries the macro stage it lives in.
  I.seeElement('[data-testid="stage-row-narrate"]');
  await seeTextLoose(I, "sniff · narrate");
  // BOOP-413: the scoped sub-stage lists its own artifacts, read from
  // the artifact fixture the tab fetches — the narrate response under
  // the sub-stage row, the fetch diff under its macro row, and the
  // macro sniff row claims neither.
  I.seeElement('[data-testid="stage-artifacts-narrate"]');
  I.see("response", '[data-testid="stage-artifacts-narrate"]');
  I.seeElement('[data-testid="stage-artifacts-fetch"]');
  I.see("diff", '[data-testid="stage-artifacts-fetch"]');
  I.dontSeeElement('[data-testid="stage-artifacts-sniff"]');
  I.seeNoConsoleErrors();
});

Scenario("the artifacts tab lists the upload from the run", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99?tab=artifacts" });
  await seeTextLoose(I, "Downloads mint a presigned URL at click time");
  I.waitForText("diff.patch", 20);
  I.see("2.0 KiB");
  I.seeElement({ role: "button", name: "Download", exact: true });
  // The click path mints a presign, fetches the bytes, and saves a blob.
  // Its mechanics are pinned by presign-download.test.ts and the mock's
  // presign route is pinned by mock-server.test.mjs; triggering a real
  // download here leaves a pending download artifact across test files.
  I.seeNoConsoleErrors();
});

Scenario("the feedback tab records a rating", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99?tab=feedback" });
  I.waitForElement('[data-testid="feedback-form"]', 20);

  let lastErr = null;
  await I.usePlaywrightTo("rate the review", async ({ page }) => {
    const submit = page.getByRole("button", { name: "Submit feedback", exact: true });
    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        await page.getByRole("radio", { name: "Rate 4", exact: true }).click({ timeout: 3000 });
      } catch (err) {
        lastErr = err;
      }
      if (!(await submit.isDisabled())) return;
      if (Date.now() > deadline) {
        throw new Error(
          `feedback submit stayed disabled after rating${lastErr ? `: ${lastErr.message}` : ""}`,
        );
      }
      await page.waitForTimeout(150);
    }
  });

  // Only the chosen dot is pressed. Cumulative aria-pressed read as
  // "three toggles down" instead of one rating.
  await I.usePlaywrightTo("only the chosen rating dot is pressed", async ({ page }) => {
    const chosen = await page.getByRole("radio", { name: "Rate 4", exact: true }).getAttribute("aria-checked");
    const below = await page.getByRole("radio", { name: "Rate 3", exact: true }).getAttribute("aria-checked");
    if (chosen !== "true") throw new Error(`Rate 4 aria-checked is ${chosen}`);
    if (below !== "false") throw new Error(`Rate 3 aria-checked is ${below}`);
  });

  let posted = null;
  I.mockRoute("**/api/tenants/acme/runs/run-99/feedback", (route) => {
    if (route.request().method() === "POST") {
      posted = route.request().postDataJSON();
    }
    route.continue();
  });

  I.fillField('textarea[placeholder="What could be better?"]', "useful finding");
  I.click({ role: "button", name: "Submit feedback", exact: true });
  await seeTextLoose(I, "Feedback recorded — thank you.");
  await I.usePlaywrightTo("wait for the feedback POST", async () => {
    const deadline = Date.now() + 10000;
    while (!posted && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!posted) throw new Error("feedback POST was not sent");
  });
  if (posted.rating !== 4) {
    throw new Error(`feedback rating is ${posted.rating}, want 4`);
  }
  I.seeNoConsoleErrors();
});

Scenario("the history tab shows this run on its own PR lineage", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99?tab=history" });
  await seeTextLoose(I, "Lineage");
  await seeTextLoose(I, "→ this run");
  I.seeNoConsoleErrors();
});

Feature("Tenant page identity");

Scenario("each tenant page carries a document title", async ({ I }) => {
  // None of the console pages had a title before this PR: every tab
  // read "Untitled" and every screen-reader page announcement was
  // blank. The suffix comes from the root layout's template; the
  // nested run route proves the segment layout forwards it.
  for (const [path, want] of [
    ["/runs", "Runs · BoopPr"],
    ["/runs/run-99", "Run detail · BoopPr"],
    ["/audit", "Audit log · BoopPr"],
  ]) {
    await openTenant(I, { path });
    await I.usePlaywrightTo(`the title names ${path}`, async ({ page }) => {
      const title = await page.title();
      if (title !== want) throw new Error(`${path} title is "${title}", want "${want}"`);
    });
  }
  I.seeNoConsoleErrors();
});

Scenario("the tenant sign-in page keeps one page-level heading", async ({ I }) => {
  // This app's root layout is chrome-free, so the login page is its own
  // outline root and the sr-only h1 is the only heading.
  I.amOnPage(`${SURFACES.tenant}/login`);
  await I.usePlaywrightTo("one h1 on the tenant login", async ({ page }) => {
    const headings = await page.locator("h1").allInnerTexts();
    if (headings.length !== 1) throw new Error(`h1 count is ${headings.length}: ${JSON.stringify(headings)}`);
  });
  I.seeNoConsoleErrors();
});
