import {
  MOCK_RECEIVER,
  clickUntilSelected,
  openTenant,
  acmeRunSlicePaths,
  seeKpi,
  seeTextLoose,
  SURFACES,
} from "./support.js";

import { chromium409Pattern, waitForChromium409 } from "./tenant-console-policy.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for the run-scoped request set to settle on `expect`, failing if
 * a `forbid` path (or any path outside `expect`) appears before the
 * settle window closes (BOOP-479 review F1/F2). The window is
 * `settleMs` (600ms by default) measured from the moment the expected
 * set is first complete; the log is polled throughout it, and every
 * poll rejects an unexpected path, so a deferred request inside that
 * bound still fails the test. A request issued after the window closes
 * is outside what a bounded check can see.
 */
async function expectRunRequests({
  expect,
  forbid = [],
  label,
  timeoutMs = 5000,
  settleMs = 600,
}) {
  const deadline = Date.now() + timeoutMs;
  let completeSince = null;
  let last = [];
  for (;;) {
    last = await acmeRunSlicePaths(label);
    const bad = forbid.find((path) => last.includes(path));
    if (bad) throw new Error(`${label}: ${bad} was fetched (${JSON.stringify(last)})`);
    const unexpected = last.find((path) => !expect.includes(path));
    if (unexpected) {
      throw new Error(`${label}: unexpected ${unexpected} (${JSON.stringify(last)})`);
    }
    const missing = expect.filter((path) => !last.includes(path));
    if (missing.length > 0) {
      completeSince = null;
    } else {
      completeSince = completeSince ?? Date.now();
      if (Date.now() - completeSince >= settleMs) return last;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `${label}: log ${JSON.stringify(last)}; missing ${JSON.stringify(missing)}`,
      );
    }
    await sleep(100);
  }
}

/**
 * The tenant pages outside the settings tree: the dashboard, billing,
 * reports, audit, the PR feed, and every run-detail tab.
 *
 * The PR and audit filters are exercised because the mock narrows on
 * the same query the page sends — a filter that never reaches the
 * receiver would otherwise pass against a static list.
 *
 * BOOP-364 console policy: every successful fixture scenario deliberately
 * uses the strict no-argument check. Missing resources are fixture drift,
 * not expected noise. Only the duplicate-trigger scenario below provokes
 * a failed resource and names its tolerance beside the assertion.
 */

Feature("Tenant dashboard");
Scenario("the shell footer shows the mock receiver stamp", async ({ I }) => {
  await openTenant(I);
  I.waitForText("receiver 9.9.9-e2e (e2e0000)", 20);
  I.see("receiver 9.9.9-e2e (e2e0000)");
  I.seeNoConsoleErrors();
});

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
  // Strict: all four report dimensions have routes in e2e/mock/routes.mjs.
  // The historical reports 404 is not an expected mock-resource failure now.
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
  I.seeNoConsoleErrors();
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
  const resourceErrors = [];
  await I.usePlaywrightTo("mock a duplicate trigger", async ({ page }) => {
    page.on("console", (msg) => {
      if (msg.type() === "error") resourceErrors.push(msg.text());
    });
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
  await I.usePlaywrightTo("verify Chromium's emitted 409 message", async () => {
    // Wording check only: as with the tolerance below, this does not
    // attribute the event to a URL. Console delivery may trail the UI.
    await waitForChromium409(resourceErrors);
  });
  // The POST /api/tenants/acme/prs/qubitquilt/boop/357/review above
  // deliberately returns 409. This scenario-local allowance matches only
  // the resource message text, which has no URL: another resource's 409
  // with identical wording would also be tolerated. It is not request-bound.
  // Other statuses, application logs, and exceptions still fail.
  I.seeNoConsoleErrors(chromium409Pattern);
});

Feature("Tenant runs feed");

Scenario("the runs status filter lists the badge labels", async ({ I }) => {
  await openTenant(I, { path: "/runs" });
  await I.usePlaywrightTo("inspect the run status filter", async ({ page }) => {
    await page.getByRole("combobox", { name: "Filter by status" }).click();
    // BOOP-539: the tenant filter reads the tenant vocabulary, not the
    // operator wire words. Four live states collapse to three labels.
    for (const label of ["Starting", "Waiting", "Running", "Completed", "Failed", "Canceled"]) {
      await page.getByRole("option", { name: label, exact: true }).waitFor();
    }
    if (await page.getByRole("option", { name: "Pending", exact: true }).count()) {
      throw new Error("tenant filter still lists the operator word Pending");
    }
  });
  await seeTextLoose(I, "1 total");
  I.see("Add the PR entity wave");
  I.seeNoConsoleErrors();
});

Scenario("Load more appends the next page, then End of list", async ({ I }) => {
  await openTenant(I, { path: "/runs" });
  // The server-rendered first page: the fixture's single run, no
  // cursor, so the served state is "End of list".
  await seeTextLoose(I, "1 total");
  I.see("End of list");

  // BOOP-479: the Load more path. The browser route gives the filtered
  // refetch a cursor and the cursor fetch a second page, so the append
  // and the terminal state are exercised the way a receiver with more
  // rows paginates. The unfiltered mount refetch still falls through to
  // the fixture.
  const runRow = (id, pr, overrides) => ({
    id,
    owner: "qubitquilt",
    repo: "boop",
    pr_number: pr,
    commit_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
    review_number: 27,
    status: "succeeded",
    started_at: "2026-09-01T12:00:00Z",
    ended_at: "2026-09-01T12:05:00Z",
    duration_ms: 300000,
    model: "claude-3-opus",
    input_tokens: 100,
    output_tokens: 50,
    total_tokens: 150,
    cost_usd: 0.42,
    step_count: 4,
    ...overrides,
  });
  let cursorUrl = null;
  I.mockRoute(/\/api\/tenants\/acme\/runs\?/, (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("cursor")) {
      cursorUrl = url;
      // O1: page 2 is only served to a query that still carries the
      // repo filter, so dropping the filter cannot fake the append.
      if (url.searchParams.get("repo") !== "qubitquilt/boop") {
        return route.continue();
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          runs: [runRow("run-360", 360, { status: "failed", cost_usd: 0.31 })],
        }),
      });
    }
    if (!url.searchParams.has("repo")) return route.continue();
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        runs: [runRow("run-99", 357)],
        next_cursor: "2026-09-01T12:05:00Z",
      }),
    });
  });

  I.fillField('input[aria-label="Filter by repo"]', "qubitquilt/boop");
  await seeTextLoose(I, "1 + more");
  I.click({ role: "button", name: "Load more", exact: true });
  await seeTextLoose(I, "2 total");
  if (cursorUrl?.searchParams.get("repo") !== "qubitquilt/boop") {
    throw new Error(`the Load more fetch lost the repo filter: ${cursorUrl}`);
  }
  I.see("qubitquilt/boop#360");
  I.see("End of list");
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

Scenario("the tenant timeline shows tasks, reasoning, and tool details without artifacts", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99?tab=stages" });
  I.waitForElement('[data-testid="tenant-timeline"]', 20);
  I.dontSeeElement('[data-testid="boop-tab-artifacts"]');
  I.dontSeeElement('[data-testid^="stage-artifacts-"]');
  await I.usePlaywrightTo("expand the recorded agent activity", async ({ page }) => {
    await page.getByTestId("stage-row-narrate").getByRole("button").first().click();
    await page.getByRole("button", { name: "Expert deep: passed", exact: true }).click();
    await page.getByRole("button", { name: "Model call openrouter: passed", exact: true }).click();
    await page.getByRole("button", { name: "Thought", exact: true }).click();
    await page.getByText("Checked the changed call sites before the review.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Tool read_file: passed", exact: true }).click();
    await page.getByText("Read 12 lines.", { exact: true }).waitFor();
  });
  I.seeNoConsoleErrors();
});

Scenario("an old artifact-tab link falls back to the tenant summary", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99?tab=artifacts" });
  await seeTextLoose(I, "Review summary");
  I.dontSeeElement('[data-testid="boop-tab-artifacts"]');
  I.seeElement('[data-testid="boop-tab-summary"][aria-selected="true"]');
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
  await seeTextLoose(I, "Feedback recorded. Thank you.");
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

Scenario("each tab switch fetches only that tab's upstream reads", async ({ I }) => {
  // BOOP-479's exit criterion: opening a run and switching tabs issues
  // only that tab's calls. The tab reads ride the server render, so
  // Playwright's request mocks never see them; the mock receiver's
  // request log is the record of what each render fetched.
  const runBase = "/api/tenants/acme/runs/run-99";

  // Reset before the first paint (review F1): the open itself is
  // measured, so an eager fetch of the other tabs fails below.
  await fetch(`${MOCK_RECEIVER}/mock/requests/reset`, { method: "POST" });
  await openTenant(I, { path: "/runs/run-99" });
  await seeTextLoose(I, "Review summary");
  // BOOP-556: the mock fixture must actually serve the strip the Summary
  // tab renders, not just satisfy the request log.
  I.seeElement('[data-testid="acceptance-strip"]');

  // The open-time set: the run plus the summary tab's slices. BOOP-479
  // pins that opening a run fetches only the active (default) tab's
  // reads; BOOP-556 (#1066) adds /acceptance-results to that set because
  // the Summary tab renders the shared acceptance strip server-side.
  await expectRunRequests({
    label: "the run open",
    expect: [
      runBase,
      `${runBase}/summary`,
      `${runBase}/findings`,
      `${runBase}/telemetry`,
      `${runBase}/acceptance-results`,
    ],
    forbid: [`${runBase}/feedback`, `${runBase}/artifacts`],
  });

  // The switches below start from a clean log.
  await fetch(`${MOCK_RECEIVER}/mock/requests/reset`, { method: "POST" });

  await clickUntilSelected(I, '[data-testid="boop-tab-findings"]');
  await seeTextLoose(I, "Vague phrasing");
  await expectRunRequests({
    label: "the findings switch",
    expect: [runBase, `${runBase}/findings`],
    forbid: [
      `${runBase}/artifacts`,
      `${runBase}/telemetry`,
      `${runBase}/feedback`,
      "/api/tenants/acme/runs",
    ],
  });

  await clickUntilSelected(I, '[data-testid="boop-tab-telemetry"]');
  await seeTextLoose(I, "Run totals");
  await expectRunRequests({
    label: "the telemetry switch",
    expect: [runBase, `${runBase}/findings`, `${runBase}/telemetry`],
    forbid: [
      `${runBase}/artifacts`,
      `${runBase}/feedback`,
      "/api/tenants/acme/runs",
    ],
  });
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
  // Strict deliberately: runs, run-99's summary slices, and audit all have
  // successful fixtures. Do not carry a reports 404 or trigger 409
  // tolerance across these navigations; unexpected resource failures fail.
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
