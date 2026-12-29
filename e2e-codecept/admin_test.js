import {
  clickUntilSelected,
  clickUntilUrl,
  expectTokenColor,
  openAdmin,
  seeElementVisible,
  seeTextLoose,
  seeUrl,
  SURFACES,
  VIEWPORTS,
} from "./support.js";

/**
 * The authenticated admin console — a port of e2e/20-admin.spec.ts.
 */

Feature("Admin gate");

Scenario("gated routes bounce to login without a session", async ({ I }) => {
  // Pinned here rather than imported: CodeceptJS specs stay plain JS and
  // this loop is a cross-surface assertion, not a unit test. The list
  // mirrors ADMIN_GATED_PREFIXES in apps/web-admin/src/lib/admin-gate.ts;
  // admin-gate.test.ts fails when a route lands outside that list, and
  // this scenario proves the redirect the route tree cannot.
  for (const path of [
    "/tenants",
    "/runs",
    "/queue",
    "/system",
    "/metrics",
    "/audit",
    "/billing",
    "/retrospectives",
    "/settings",
  ]) {
    I.amOnPage(`${SURFACES.admin}${path}`);
    const current = new URL(await I.grabCurrentUrl());
    if (current.pathname !== "/login") {
      throw new Error(`${path} did not bounce to /login (got ${current.pathname})`);
    }
    const ret = decodeURIComponent(current.searchParams.get("return") ?? "");
    if (ret !== path) throw new Error(`return param is "${ret}", expected "${path}"`);
  }
});

Scenario("a minted session gets through the gate", async ({ I }) => {
  await openAdmin(I, "/tenants");
  await seeUrl(I, /^\/tenants$/);
  I.seeElement("[data-boop-shell]");
});

Scenario("the workspace chrome mounts", async ({ I }) => {
  await openAdmin(I, "/tenants");
  I.seeElement("[data-boop-shell]");
  I.seeElement('[data-testid="boop-workspace-switcher"]');
  I.seeElement('[data-testid="boop-user-row"]');
});

Feature("Admin navigation");

const NAV = [
  { key: "tenants", label: "Tenants", path: "/tenants" },
  { key: "runs", label: "Runs", path: "/runs" },
  { key: "queue", label: "Queue", path: "/queue" },
  { key: "metrics", label: "Metrics", path: "/metrics" },
  { key: "audit", label: "Audit", path: "/audit" },
  { key: "billing", label: "Billing", path: "/billing" },
];

for (const item of NAV) {
  Scenario(`${item.label} nav item routes and marks itself active`, async ({ I }) => {
    await openAdmin(I, "/");
    const link = `[data-testid="boop-nav-${item.key}"]`;
    I.seeElement(link);
    await clickUntilUrl(I, link, new RegExp(`${item.path}$`));

    // The active key is derived from the path; the sidebar stays in sync.
    // The colour is compared against the token, not a hex: the
    // palette moves, and a hex in the test goes stale with it.
    await expectTokenColor(I, link, "--boop-fg-strong");
  });
}

Scenario("nav items are real anchors, so cmd-click opens a tab", async ({ I }) => {
  await openAdmin(I, "/");
  I.seeElement('[data-testid="boop-nav-metrics"]');
  await I.usePlaywrightTo("inspect the nav anchor", async ({ page }) => {
    const el = page.locator('[data-testid="boop-nav-metrics"]').first();
    const tag = await el.evaluate((n) => n.tagName);
    const href = await el.getAttribute("href");
    if (tag !== "A") throw new Error(`nav item is a ${tag}, not an anchor`);
    if (href !== "/metrics") throw new Error(`nav href is ${href}`);
  });
});

Feature("Admin pages render with fixture data");

for (const path of ["/", "/tenants", "/runs", "/queue", "/metrics", "/audit", "/billing", "/settings"]) {
  Scenario(`${path} renders without a console error`, async ({ I }) => {
    await openAdmin(I, path);
    I.seeElement("body");
    I.dontSee("Something went wrong");
    I.seeNoConsoleErrors();
  });
}

Feature("Admin runs surface");

Scenario("the global list renders rows from two tenants plus a legacy run", async ({ I }) => {
  await openAdmin(I, "/runs");
  await seeElementVisible(I, '[data-testid="runs-filters"]');
  await seeTextLoose(I, "qubitquilt/boop#357");
  await seeTextLoose(I, "higharc/product#23929");
  await I.usePlaywrightTo("the runs table shows both tenants", async ({ page }) => {
    const rows = page.getByRole("row");
    const acme = rows.filter({ hasText: "qubitquilt/boop#357" });
    const legacy = rows.filter({ hasText: "higharc/product#23929" });
    if ((await acme.getByText("acme", { exact: true }).count()) !== 1) {
      throw new Error("acme tenant cell missing");
    }
    if ((await legacy.getByText("legacy", { exact: true }).count()) !== 1) {
      throw new Error("legacy tenant cell missing");
    }
  });
  I.seeNoConsoleErrors();
});

Scenario("the status filter narrows server-side through the URL", async ({ I }) => {
  await openAdmin(I, "/runs?status=failed");
  I.waitForText("higharc/product#23929", 15);
  I.dontSee("qubitquilt/boop#357");
});

Scenario("a row click previews the run, and the inspector opens the detail", async ({ I }) => {
  await openAdmin(I, "/runs");

  // Clicking a row selects it for the inspector beside the table.
  // The split view is for comparing runs without losing your place,
  // so the click previews and the link navigates.
  await I.usePlaywrightTo("click the run row until the inspector shows it", async ({ page }) => {
    const deadline = Date.now() + 30000;
    for (;;) {
      const shown = await page.locator('[data-testid="run-inspector"]').count();
      if (shown > 0) {
        const text = await page.locator('[data-testid="run-inspector"]').innerText();
        if (text.includes("#357")) return;
      }
      try {
        await page.locator('tr:has-text("#357")').first().locator("td").nth(3).click({ timeout: 5000 });
      } catch {
        // hydration race
      }
      if (Date.now() > deadline) throw new Error("the inspector did not show the run");
    }
  });
  await seeTextLoose(I, "Run completed");

  // And the inspector's link leads to the full trace.
  const detail = /\/runs\/run-staged-1$/;
  await I.usePlaywrightTo("open the run from the inspector", async ({ page }) => {
    const deadline = Date.now() + 30000;
    for (;;) {
      if (detail.test(page.url())) break;
      try {
        await page.locator('[data-testid="run-inspector-open"]').first().click({ timeout: 5000 });
      } catch {
        // hydration race
      }
      try {
        await page.waitForURL(detail, { timeout: 2000 });
      } catch {
        // not yet
      }
      if (Date.now() > deadline) throw new Error(`run detail did not open (at ${page.url()})`);
    }
  });
  await clickUntilSelected(I, '[data-testid="boop-tab-stages"]');
  I.waitForElement('[data-testid="stage-bar-clone"]', 15);
  I.seeElement('[data-testid="stage-bar-deep"]');
  // BOOP-374: the stage list with each stage's outcome, its
  // artifacts, and the telemetry it spent.
  I.waitForElement('[data-testid="stage-timeline"]', 15);
  I.seeElement('[data-testid="stage-row-clone"]');
  I.seeElement('[data-testid="stage-row-deep"]');
  await I.usePlaywrightTo("the stage outcomes are scoped to the stage rows", async ({ page }) => {
    const timeline = page.locator('[data-testid="stage-timeline"]');
    const rows = timeline.locator('[data-testid^="stage-row-"]');
    const count = await rows.count();
    if (count === 0) throw new Error("no stage rows found");
    // Each row carries its own outcome text; a word elsewhere on the page cannot satisfy the check.
    for (const row of await rows.all()) {
      const rowId = await row.getAttribute("data-testid");
      const text = await row.innerText();
      if (!text) throw new Error(`${rowId} has no text`);
    }
    // The fixture stages carry passed and failed outcomes.
    const passed = rows.filter({ hasText: /passed/i });
    const failed = rows.filter({ hasText: /failed/i });
    if ((await passed.count()) === 0) throw new Error("no stage row carries 'passed'");
    if ((await failed.count()) === 0) throw new Error("no stage row carries 'failed'");
  });
  I.seeElement('[data-testid="stage-artifacts-clone"]');
  I.seeElement('[data-testid="stage-telemetry-deep"]');
  I.waitForText("Expert deep: passed", 15);
  I.click({ role: "button", name: "Expert deep: passed", exact: true });
  I.see("Tool read_file: passed");
  await clickUntilSelected(I, '[data-testid="boop-tab-telemetry"]');
  await seeTextLoose(I, "Per-skill spend");
});

Scenario("the legacy run detail degrades to empty sections", async ({ I }) => {
  await openAdmin(I, "/runs/run-legacy-1");
  await clickUntilSelected(I, '[data-testid="boop-tab-stages"]');
  I.waitForText("No stage rows recorded for this run.", 15);
  await clickUntilSelected(I, '[data-testid="boop-tab-artifacts"]');
  I.see("This run recorded no artifacts.");
  I.dontSeeElement('[data-testid="stale-heartbeat"]');
  // The Log tab is not opened, so nothing fetches this run's missing
  // log artifact and the page makes no request that 404s.
  I.seeNoConsoleErrors();
});

Scenario("the artifacts tab loads the selected file's bytes", async ({ I }) => {
  await openAdmin(I, "/runs/run-staged-1");
  await clickUntilSelected(I, '[data-testid="boop-tab-artifacts"]');
  await seeTextLoose(I, "--- a/src/x.ts");
  I.click({ role: "button", name: "review.json", exact: true });
  await seeTextLoose(I, '"verdict": "approve"');
  I.click({ role: "button", name: "diff.txt", exact: true });
  await seeTextLoose(I, "--- a/src/x.ts");
  I.seeNoConsoleErrors();
});

Scenario("an uploaded artifact missing from storage shows the fetch error", async ({ I }) => {
  await openAdmin(I, "/runs/run-staged-1");
  await clickUntilSelected(I, '[data-testid="boop-tab-artifacts"]');
  let miss = null;
  await I.usePlaywrightTo("click runner.log and capture the 404", async ({ page }) => {
    const [res] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.status() === 404 &&
          new URL(r.url()).pathname ===
            "/api/admin/runs/run-staged-1/artifacts/3/raw",
      ),
      page.getByRole("button", { name: "runner.log", exact: true }).click(),
    ]);
    miss = {
      type: res.headers()["content-type"],
      text: await res.text(),
    };
  });
  await seeTextLoose(I, "boop api 404");
  if (!/^text\/plain/.test(miss.type ?? "")) {
    throw new Error(`missing artifact content-type is ${miss.type}`);
  }
  if (miss.text.trim() !== "artifact not found") {
    throw new Error(`missing artifact body is ${JSON.stringify(miss.text)}`);
  }
});

Feature("Admin log viewer");

Scenario("a terminal run renders parsed artifact lines with filters", async ({ I }) => {
  await openAdmin(I, "/runs/run-staged-1");
  await clickUntilSelected(I, '[data-testid="boop-tab-log"]');
  I.waitForText("minted installation token", 15);
  I.see("expert deep failed");
  I.see("panic: goroutine stack overflow");

  await I.usePlaywrightTo("filter the log by stage", async ({ page }) => {
    await page.getByTestId("log-stage-filter").click();
    await page.getByRole("option", { name: "auth", exact: true }).click();
  });
  await I.usePlaywrightTo("wait for the filtered log", async ({ page }) => {
    await page.locator('[data-testid="log-lines"]').getByText("minted installation token").first().waitFor();
    const still = await page.locator('[data-testid="log-lines"]').getByText("expert deep failed").count();
    if (still !== 0) throw new Error("stage filter did not narrow the log");
  });
  I.seeNoConsoleErrors();
});

Scenario("a running run streams live and flips to the artifact after end", async ({ I }) => {
  await openAdmin(I, "/runs/run-live-1");
  await clickUntilSelected(I, '[data-testid="boop-tab-log"]');
  I.waitForText("artifact log line after end", 15);
  I.dontSeeElement('[data-testid="log-fallback"]');
  I.seeNoConsoleErrors();
});

Scenario("a stale heartbeat renders the stalled badge linking to /system", async ({ I }) => {
  await openAdmin(I, "/runs/run-fallback-1");
  I.waitForElement('[data-testid="stale-heartbeat"]', 15);
  await I.usePlaywrightTo("read the badge href", async ({ page }) => {
    const href = await page.locator('[data-testid="stale-heartbeat"]').first().getAttribute("href");
    if (href !== "/system") throw new Error(`stale-heartbeat href is ${href}`);
  });
});

Scenario("a broken SSE stream falls back to run-detail polling", async ({ I }) => {
  await openAdmin(I, "/runs/run-fallback-1");
  await clickUntilSelected(I, '[data-testid="boop-tab-log"]');
  I.waitForElement('[data-testid="log-fallback"]', 15);
});

Scenario("a run with no log artifact shows the error and Retry control", async ({ I }) => {
  await openAdmin(I, "/runs/run-legacy-1");
  let miss = null;
  await I.usePlaywrightTo("open the log tab and capture the missing-log 404", async ({ page }) => {
    const wait = page.waitForResponse(
      (r) =>
        r.status() === 404 &&
        new URL(r.url()).pathname === "/api/admin/runs/run-legacy-1/logs/raw",
      { timeout: 15000 },
    );
    const tab = page.getByTestId("boop-tab-log");
    const deadline = Date.now() + 15000;
    for (;;) {
      await tab.click({ timeout: 3000 }).catch(() => {});
      if ((await tab.getAttribute("aria-selected")) === "true") break;
      if (Date.now() > deadline) throw new Error("log tab did not activate");
      await page.waitForTimeout(150);
    }
    const res = await wait;
    miss = { type: res.headers()["content-type"], text: await res.text() };
  });
  await seeTextLoose(I, "boop api 404");
  I.seeElement({ role: "button", name: "Retry", exact: true });
  if (!/^text\/plain/.test(miss.type ?? "")) {
    throw new Error(`missing log content-type is ${miss.type}`);
  }
  if (miss.text.trim() !== "no logs artifact for run run-legacy-1") {
    throw new Error(`missing log body is ${JSON.stringify(miss.text)}`);
  }
  I.seeNoConsoleErrors("Failed to load resource.*404");
});

Feature("Admin operator controls and system pages");

Scenario("a terminal run shows the rerun control with the confirm + reason flow", async ({ I }) => {
  await openAdmin(I, "/runs/run-staged-1");
  await I.usePlaywrightTo("open the rerun confirm", async ({ page }) => {
    const deadline = Date.now() + 15000;
    for (;;) {
      if (await page.locator('[data-testid="rerun-confirm"]').count()) return;
      try {
        await page.getByRole("button", { name: "Re-run" }).click({ timeout: 5000 });
      } catch {
        // hydration race
      }
      if (Date.now() > deadline) throw new Error("rerun confirm did not render");
    }
  });
  await I.usePlaywrightTo("confirm is disabled until a reason", async ({ page }) => {
    if (!(await page.locator('[data-testid="rerun-confirm"]').isDisabled())) {
      throw new Error("rerun confirm is enabled with no reason");
    }
  });
  I.fillField("#run-reason-input", "fixture requeue");
  I.click('[data-testid="rerun-confirm"]');
  I.waitForText("Re-run minted: run-staged-1", 15);
  I.seeNoConsoleErrors();
});

Scenario("a running run shows the cancel control and records the cancel", async ({ I }) => {
  await openAdmin(I, "/runs/run-fallback-1");
  await I.usePlaywrightTo("open the cancel confirm", async ({ page }) => {
    const deadline = Date.now() + 15000;
    for (;;) {
      if (await page.locator('[data-testid="cancel-confirm"]').count()) return;
      try {
        await page.getByRole("button", { name: "Cancel run" }).click({ timeout: 5000 });
      } catch {
        // hydration race
      }
      if (Date.now() > deadline) throw new Error("cancel confirm did not render");
    }
  });
  await I.usePlaywrightTo("cancel confirm is disabled until a reason", async ({ page }) => {
    if (!(await page.locator('[data-testid="cancel-confirm"]').isDisabled())) {
      throw new Error("cancel confirm is enabled with no reason");
    }
  });
  I.fillField("#run-reason-input", "runaway repo");
  I.click('[data-testid="cancel-confirm"]');
  I.waitForText("Cancel recorded", 15);
});

Scenario("/system renders all five sections against the fixture", async ({ I }) => {
  await openAdmin(I, "/system");
  I.waitForText("Running with no heartbeat past the reconciler's 1h orphan grace", 15);
  I.seeElement({ role: "link", name: "boop-acme-stuck-1-aaaaaaa" });
  I.see("Performance");
  I.see("Analysis conditions (30d)");
  I.see("Fleet (24h)");
  // Figure labels are CSS-uppercased and I.see reads rendered text.
  I.see("RECEIVER");
  I.see("9.9.9-e2e");
  I.see("(e2e0000)");
  I.see("6.5s");
  I.see("11.4s");
  I.seeNoConsoleErrors();
});

Scenario("/metrics/series renders the explorer's chart", async ({ I }) => {
  await openAdmin(I, "/metrics/series");
  I.waitForText("buckets", 15);
  I.seeNoConsoleErrors();
});

Scenario("/metrics/errors renders the overlay + failure classes", async ({ I }) => {
  await openAdmin(I, "/metrics/errors");
  I.waitForText("json_parse_fail", 15);
  I.seeNoConsoleErrors();
});

Scenario("the home page shows real numbers instead of dashes", async ({ I }) => {
  await openAdmin(I, "/");
  I.waitForText("Runs today", 90);
  I.dontSee("lands in");
  I.seeNoConsoleErrors();
});

Feature("Admin responsive");

Scenario("the sidebar collapses to an icon rail on tablet", async ({ I }) => {
  await openAdmin(I, "/");
  I.waitForElement("[data-boop-shell] aside", 30);
  I.resizeWindow(VIEWPORTS.tablet.width, VIEWPORTS.tablet.height);
  await I.usePlaywrightTo("read the rail width", async ({ page }) => {
    const width = await page
      .locator("[data-boop-shell] aside")
      .first()
      .evaluate((el) => getComputedStyle(el).width);
    if (width !== "60px") throw new Error(`rail width is ${width}`);
  });
  I.dontSeeElement("[data-boop-shell] [data-boop-rail-hide]");
});

Scenario("phone switches to bottom nav and topbar menu trigger", async ({ I }) => {
  await openAdmin(I, "/");
  I.resizeWindow(VIEWPORTS.phone.width, VIEWPORTS.phone.height);
  I.dontSeeElement("[data-boop-shell] > aside");
  await seeElementVisible(I, '[data-testid="boop-bottom-nav"]');
  await seeElementVisible(I, '[data-testid="boop-topbar-menu-trigger"]');
  await I.usePlaywrightTo("check overflow", async ({ page }) => {
    const overflow = await page.evaluate(() => {
      const de = document.documentElement;
      return de.scrollWidth - de.clientWidth;
    });
    if (overflow > 1) throw new Error(`page scrolls ${overflow}px sideways`);
  });
});

Feature("Admin keyboard and page identity");

Scenario("a run row is keyboard-selectable", async ({ I }) => {
  await openAdmin(I, "/runs");

  // A clickable row is focusable only because DataTable adds tabIndex
  // when it receives onRowClick. Enter on the row selects it for the
  // inspector, exactly like the mouse does.
  await I.usePlaywrightTo("Enter on the row opens the inspector", async ({ page }) => {
    const row = page.locator('tr:has-text("#357")').first();
    await row.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="run-inspector"]', { timeout: 15000 });
    const text = await page.locator('[data-testid="run-inspector"]').innerText();
    if (!text.includes("#357")) throw new Error("the inspector did not follow the row");
  });
  I.seeNoConsoleErrors();
});

Scenario("Enter on a link inside a run row follows the link", async ({ I }) => {
  await openAdmin(I, "/runs");

  // The row's keydown handler must bail when the event came from a
  // child, or Enter on this link would select the row and
  // preventDefault the navigation.
  await I.usePlaywrightTo("Enter on the tenant link follows it", async ({ page }) => {
    const link = page
      .locator('tr:has-text("#357")')
      .first()
      .getByRole("link", { name: "acme", exact: true });
    await link.focus();
    await page.keyboard.press("Enter");
    await page.waitForURL("**/tenants/acme", { timeout: 15000 });
  });
  I.seeNoConsoleErrors();
});

Scenario("the sign-in page has exactly one page-level heading", async ({ I }) => {
  // The admin shell wraps /login too, so its topbar title is the page's
  // h1. A second h1 here would announce "Boop admin" and then repeat.
  I.amOnPage(`${SURFACES.admin}/login`);
  await I.usePlaywrightTo("one h1, named for the page", async ({ page }) => {
    const headings = await page.locator("h1").allInnerTexts();
    if (headings.length !== 1) throw new Error(`h1 count is ${headings.length}: ${JSON.stringify(headings)}`);
    if (headings[0].trim() !== "Sign in") throw new Error(`h1 reads "${headings[0]}"`);
  });
  I.seeNoConsoleErrors();
});

Feature("Admin operator queue");

Scenario("the queue shows waiting and running work in separate bounded sections", async ({ I }) => {
  await openAdmin(I, "/queue");
  I.seeElement('[data-testid="queue-view"]');
  I.seeElement('[data-testid="queue-section-queued"]');
  I.seeElement('[data-testid="queue-section-parked"]');
  I.seeElement('[data-testid="queue-section-running"]');

  await I.usePlaywrightTo("the oldest wait leads and only it is amber", async ({ page }) => {
    const queued = page.locator('[data-testid="queue-table-queued"] [data-testid^="queue-row-"]');
    const ids = await queued.evaluateAll((rows) =>
      rows.map((r) => r.getAttribute("data-testid")),
    );
    if (ids[0] !== "queue-row-run-queue-old") {
      throw new Error(`oldest wait did not lead: ${JSON.stringify(ids)}`);
    }
    const oldWait = page.locator('[data-testid="queue-wait-run-queue-old"] span').first();
    const cls = (await oldWait.getAttribute("class")) ?? "";
    if (!cls.includes("text-tier-followup")) {
      throw new Error(`a long wait is not follow-up amber: ${cls}`);
    }
    // The assertion claims *only* the long wait is amber, so prove the
    // short wait next to it is not: a blanket amber rule passes the
    // positive check alone.
    const shortWait = page.locator('[data-testid="queue-wait-run-queue-new"] span').first();
    const shortCls = (await shortWait.getAttribute("class")) ?? "";
    if (shortCls.includes("text-tier-followup")) {
      throw new Error(`a short wait is wrongly amber: ${shortCls}`);
    }
    const runningFor = page.locator('[data-testid="queue-running-for-run-running-1"]');
    const runningCls = (await runningFor.getAttribute("class")) ?? "";
    if (runningCls.includes("text-tier-followup")) {
      throw new Error("running for must never be coloured");
    }
  });

  // The shared status badges, unchanged: the queue adds no badge of its own.
  I.seeElement('[data-testid="run-status-queued"]');
  I.seeElement('[data-testid="run-status-parked"]');
  I.seeElement('[data-testid="run-status-running"]');
  // Both waits and the park reason are named in plain words.
  await seeTextLoose(I, "for a free slot in qubitquilt/boop");
  await seeTextLoose(I, "for the review to finish, or for approval");
  I.dontSee("Unroutable");
  I.seeNoConsoleErrors();
});

Scenario("the queue is a table with no horizontal scroll on a phone", async ({ I }) => {
  I.resizeWindow(VIEWPORTS.phone.width, VIEWPORTS.phone.height);
  await openAdmin(I, "/queue");
  await seeElementVisible(I, '[data-testid="queue-table-queued"]');
  await I.usePlaywrightTo("no page-level horizontal scroll", async ({ page }) => {
    const overflow = await page.evaluate(() => {
      const de = document.documentElement;
      return { scrollWidth: de.scrollWidth, clientWidth: de.clientWidth };
    });
    if (overflow.scrollWidth > overflow.clientWidth + 1) {
      throw new Error(
        `queue scrolls ${overflow.scrollWidth - overflow.clientWidth}px sideways`,
      );
    }
  });
  I.seeNoConsoleErrors();
});

Scenario("one failed queue section stays visible beside the sections that loaded", async ({ I }) => {
  await I.setCookie({
    name: "boop_mock_queue_fail",
    value: "queued",
    domain: "localhost",
    path: "/",
  });
  try {
    await openAdmin(I, "/queue");
    // The failure is named in its own section, not turned into an empty
    // queue or a page-wide error.
    await seeTextLoose(I, "The queued feed could not be read");
    I.dontSee("No queued runs");
    I.seeElement('[data-testid="queue-row-run-parked-1"]');
    I.seeElement('[data-testid="queue-row-run-running-1"]');
    I.seeNoConsoleErrors();
  } finally {
    await I.clearCookie();
  }
});
