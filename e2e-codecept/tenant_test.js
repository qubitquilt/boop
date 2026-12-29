import { clickUntilUrl, dontSeeTextLoose, openTenant, seeElementVisible, seeTextLoose, seeUrl, SURFACES, VIEWPORTS } from "./support.js";

/**
 * The authenticated tenant console — a port of e2e/30-tenant.spec.ts.
 */

Feature("Tenant gate");

Scenario("/t/* bounces to login without a session", async ({ I }) => {
  I.amOnPage(`${SURFACES.tenant}/t/acme/home`);
  const current = new URL(await I.grabCurrentUrl());
  if (current.pathname !== "/login") {
    throw new Error(`did not bounce to /login (got ${current.pathname})`);
  }
  if (current.searchParams.get("slug") !== "acme") {
    throw new Error(`slug param is ${current.searchParams.get("slug")}`);
  }
});

Scenario("a minted session gets through the gate", async ({ I }) => {
  await openTenant(I);
  await seeUrl(I, /^\/t\/acme\/home$/);
  await seeElementVisible(I, "[data-boop-shell]");
});

Feature("Tenant shell");

Scenario("the workspace switcher shows the tenant name", async ({ I }) => {
  await openTenant(I);
  I.see("Acme Corp");
  I.seeElement('[data-testid="boop-workspace-switcher"]');
});

Scenario("the workspace switcher lists memberships and switches to a safe home route", async ({ I }) => {
  I.setCookie({ name: "boop_test_multi", value: "1", domain: "localhost", path: "/" });
  await openTenant(I);
  await I.usePlaywrightTo("open the workspace menu", async ({ page }) => {
    await page.getByRole("button", { name: /Switch workspace/ }).click();
    await page.getByRole("menuitem", { name: /other-workspace/ }).waitFor();
  });
  I.seeElement('a[href="/t/other-workspace/home"]');

  // The href existing is not the same as the switch working — the
  // review's F4. Click the menu item and let the browser prove the
  // navigation commits and the target workspace's shell renders.
  //
  // A single click with a generous wait, not clickUntilUrl: the menu
  // closes on click, so a retry has no link left to click. The wait is
  // long because this is the first request for the route and the dev
  // server compiles it on demand.
  await I.usePlaywrightTo("switch to the other workspace", async ({ page }) => {
    await page.getByRole("menuitem", { name: /other-workspace/ }).click();
    await page.waitForURL(/\/t\/other-workspace\/home$/, { timeout: 30000 });
  });
  await seeUrl(I, /^\/t\/other-workspace\/home$/);
  await seeElementVisible(I, "[data-boop-shell]");
  // The URL and the shell both survive a soft navigation that never
  // swaps the layout, so name the target workspace. The switcher's
  // current-workspace label comes from the target's own summary, which
  // the Acme shell does not render.
  await seeTextLoose(I, "Other Workspace");
});

Scenario("the sidebar carries the primary nav and the workspace section", async ({ I }) => {
  await openTenant(I);
  for (const key of ["home", "runs", "prs", "reports", "billing"]) {
    I.seeElement(`[data-testid="boop-nav-${key}"]`);
  }
  for (const key of ["settings", "audit"]) {
    I.seeElement(`[data-testid="boop-nav-${key}"]`);
  }
  I.dontSeeElement('[data-testid="boop-nav-persona"]');
  I.dontSeeElement('[data-testid="boop-nav-members"]');
});

Scenario("nav items are real anchors with slug-scoped hrefs", async ({ I }) => {
  await openTenant(I);
  await I.usePlaywrightTo("inspect the runs nav anchor", async ({ page }) => {
    const el = page.locator('[data-testid="boop-nav-runs"]').first();
    const tag = await el.evaluate((n) => n.tagName);
    const href = await el.getAttribute("href");
    if (tag !== "A") throw new Error(`nav item is a ${tag}, not an anchor`);
    if (href !== "/t/acme/runs") throw new Error(`nav href is ${href}`);
  });
});

Scenario("clicking a nav item routes without a full document load", async ({ I }) => {
  await openTenant(I);
  await I.usePlaywrightTo("stamp the document", async ({ page }) => {
    // Wait for hydration: a click on an un-hydrated <a> does a real nav.
    await page.waitForTimeout(1500);
    await page.evaluate(() => {
      window.__spa = true;
    });
  });

  await clickUntilUrl(I, '[data-testid="boop-nav-runs"]', /\/t\/acme\/runs$/);

  await I.usePlaywrightTo("the stamp survived", async ({ page }) => {
    const kept = await page.evaluate(() => window.__spa === true);
    if (!kept) throw new Error("nav click did a full document load");
  });
});

Feature("Tenant pages render with fixture data");

const PAGES = ["/home", "/runs", "/prs", "/reports", "/billing", "/audit"];

for (const path of PAGES) {
  Scenario(`${path} renders without a console error`, async ({ I }) => {
    await openTenant(I, { path });
    I.seeElement("[data-boop-shell]");
    I.dontSee("Something went wrong");
    I.seeNoConsoleErrors();
  });
}

Feature("Runs index");

Scenario("a run row renders with its cost and duration, no model column", async ({ I }) => {
  await openTenant(I, { path: "/home" });
  await seeElementVisible(I, '[data-boop-shell] a[href="/t/acme/runs/run-99"]');
  await seeTextLoose(I, "qubitquilt/boop#357");
  await seeTextLoose(I, "$0.42");
  await dontSeeTextLoose(I, "claude-3-opus", {
    within: '[data-testid="home-recent-runs"]',
  });
  await seeTextLoose(I, "5m 0s");
});

Scenario("the runs list row carries the PR title and is clickable", async ({ I }) => {
  await openTenant(I, { path: "/runs" });
  I.waitForText("Add the PR entity wave", 15);
  I.see("qubitquilt/boop#357");
  await I.usePlaywrightTo("click the run row until detail opens", async ({ page }) => {
    const re = /\/t\/acme\/runs\/run-99/;
    const deadline = Date.now() + 20000;
    for (;;) {
      if (re.test(page.url())) return;
      try {
        await page
          .getByText("Add the PR entity wave")
          .filter({ visible: true })
          .first()
          .click({ timeout: 5000 });
      } catch {
        // hydration race
      }
      try {
        await page.waitForURL(re, { timeout: 2000 });
      } catch {
        // not yet
      }
      if (Date.now() > deadline) throw new Error(`run detail did not open (at ${page.url()})`);
    }
  });
});

Feature("PR detail");

Scenario("the header renders the PR facts and the runs table links out", async ({ I }) => {
  await openTenant(I, { path: "/prs/qubitquilt/boop/357" });
  I.see("Add the PR entity wave");
  I.see("+120");
  I.see("cached facts");
  await I.usePlaywrightTo("settle the PR page", async ({ page }) => {
    await page.waitForLoadState("networkidle");
  });
  await seeTextLoose(I, "Every review");
  await I.usePlaywrightTo("click the first review row", async ({ page }) => {
    // The findings ledger is the first table on the hub; the review
    // history is the second. Click the review row, not the finding.
    await page
      .locator("[data-boop-shell] table")
      .nth(1)
      .locator("tbody tr")
      .first()
      .click({ timeout: 10000 });
    await page.waitForURL(/\/t\/acme\/runs\/run-99/, { timeout: 10000 });
  });
});

Scenario("the findings status filter is keyboard operable", async ({ I }) => {
  await openTenant(I, { path: "/prs/qubitquilt/boop/357" });
  await I.usePlaywrightTo("drive the toggle group by keyboard", async ({ page }) => {
    // BOOP-495: the group is a radiogroup whose root takes the tab stop
    // and forwards focus to its active item. That forwarding is why a
    // scanner that only reads document.activeElement calls the root
    // unreachable; this test drives the real keys instead.
    const group = page.locator('[data-slot="toggle-group"]').first();
    await group.waitFor({ timeout: 10000 });
    if ((await group.getAttribute("role")) !== "radiogroup") {
      throw new Error(`status filter is not a radiogroup: ${await group.getAttribute("role")}`);
    }
    const items = group.locator('[data-slot="toggle-group-item"]');
    if ((await items.count()) < 2) throw new Error("expected at least two status options");

    // Start before the document's tab sequence, then drive real Tab
    // presses until the radiogroup is reached. Radix forwards the same
    // Tab focus from the group root to its active radio, so record both
    // focusin events. No locator.focus() call is used in this scenario.
    await page.evaluate(() => {
      const group = document.querySelector('[data-slot="toggle-group"]');
      if (!group) throw new Error("toggle group is missing");
      window.__groupFocusEvents = [];
      document.addEventListener("focusin", (event) => {
        const target = event.target;
        if (target === group || group.contains(target)) {
          const slot = target.getAttribute("data-slot") ?? "group-root";
          window.__groupFocusEvents.push(slot);
        }
      }, true);
      document.body.focus();
    });
    let entered = false;
    for (let i = 0; i < 150; i++) {
      await page.keyboard.press("Tab");
      entered = await page.evaluate(
        () => document.activeElement?.getAttribute("data-slot") === "toggle-group-item",
      );
      if (entered) break;
    }
    if (!entered) throw new Error("Tab never reached an option in the findings filter");
    const focusEvents = await page.evaluate(() => window.__groupFocusEvents ?? []);
    console.log(`Findings filter Tab focus events: ${JSON.stringify(focusEvents)}`);
    if (!focusEvents.includes("toggle-group") || !focusEvents.includes("toggle-group-item")) {
      throw new Error(`Tab focus did not pass through the group root to its active option: ${JSON.stringify(focusEvents)}`);
    }

    const before = await page.evaluate(() =>
      [...document.querySelectorAll('[data-slot="toggle-group-item"]')].map((b) =>
        b.getAttribute("aria-checked"),
      ),
    );
    const stopBefore = await page.evaluate(() =>
      [...document.querySelectorAll('[data-slot="toggle-group-item"]')].findIndex(
        (b) => b.getAttribute("tabindex") === "0",
      ),
    );
    await page.keyboard.press("ArrowRight");
    // Wait for the roving stop to move, not for a fixed sleep.
    await page.waitForFunction(
      (from) =>
        [...document.querySelectorAll('[data-slot="toggle-group-item"]')].findIndex(
          (b) => b.getAttribute("tabindex") === "0",
        ) !== from,
      stopBefore,
      { timeout: 5000 },
    );
    const movedTo = await page.evaluate(
      () => document.activeElement?.textContent?.trim() ?? "",
    );
    await page.keyboard.press("Space");
    await page.waitForFunction(
      (prev) =>
        [...document.querySelectorAll('[data-slot="toggle-group-item"]')]
          .map((b) => b.getAttribute("aria-checked"))
          .join() !== prev,
      before.join(),
      { timeout: 5000 },
    );
    const after = await page.evaluate(() =>
      [...document.querySelectorAll('[data-slot="toggle-group-item"]')].map((b) =>
        b.getAttribute("aria-checked"),
      ),
    );
    if (JSON.stringify(before) === JSON.stringify(after)) {
      throw new Error(`Space did not change the selection (${movedTo}): ${JSON.stringify(after)}`);
    }
    if (after.filter((v) => v === "true").length !== 1) {
      throw new Error(`expected exactly one checked option, got ${JSON.stringify(after)}`);
    }

    // The checked option has to look different, not only announce it.
    const look = await page.evaluate(() =>
      [...document.querySelectorAll('[data-slot="toggle-group-item"]')].map((b) => {
        const cs = getComputedStyle(b);
        return `${cs.backgroundColor}|${cs.borderColor}|${cs.color}`;
      }),
    );
    const on = look.filter((_, i) => after[i] === "true");
    const off = look.filter((_, i) => after[i] !== "true");
    for (const a of on) {
      if (off.includes(a)) throw new Error("the selected option looks identical to an unselected one");
    }
  });
});

Scenario("a severity tag filters the findings table", async ({ I }) => {
  await openTenant(I, { path: "/prs/qubitquilt/boop/357" });
  await I.usePlaywrightTo("settle the PR page", async ({ page }) => {
    await page.waitForLoadState("networkidle");
  });
  await I.usePlaywrightTo("check the findings filter", async ({ page }) => {
    const table = page.locator("[data-boop-shell] table").nth(0);
    const before = await table.locator("tbody tr").count();
    if (before !== 2) throw new Error(`expected 2 findings rows, got ${before}`);
    await page.locator('[data-testid="boop-tag-high"]').click();
    await page.getByText("Blocking: the loop skips the last element").first().waitFor();
    const after = await table.locator("tbody tr").count();
    if (after !== 1) throw new Error(`expected 1 findings row after filter, got ${after}`);
    const dup = await page.getByText("Wasteful duplicate call").count();
    if (dup !== 0) throw new Error("resolved finding still visible after high filter");
  });
});

Scenario("the prompt dialog follows the findings state filter", async ({ I }) => {
  await openTenant(I, { path: "/prs/qubitquilt/boop/357" });
  await I.usePlaywrightTo("settle the PR page", async ({ page }) => {
    await page.waitForLoadState("networkidle");
  });
  await I.usePlaywrightTo("grant clipboard access", async ({ page }) => {
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: SURFACES.tenant,
      });
  });

  I.click({ role: "button", name: "Prompt agent", exact: true });

  await I.usePlaywrightTo("the prompt follows the state filter", async ({ page }) => {
    const dialog = page.getByRole("dialog", { name: "Prompt agent" });
    const prompt = dialog.locator("pre");

    // The API's default state is open: the first prompt names the open
    // finding and says what the filter left out.
    await prompt
      .filter({ hasText: "Blocking: the loop skips the last element" })
      .waitFor({ timeout: 15000 });
    await dialog
      .getByText("Coverage: 1 of 2 findings shown (1 excluded by the filter).")
      .waitFor();
    await dialog.getByText("boop prs prompt qubitquilt/boop#357 --state open").waitFor();

    // Positive control for the run-scope check below: the same locator
    // matches here, so a count of 0 there cannot mean "the locator is
    // wrong". The single-select ToggleGroup root is also a named
    // radiogroup, with the radios inside it.
    const filter = dialog.getByLabel("Findings to include");
    if ((await filter.count()) !== 1) {
      throw new Error("the PR dialog is missing its findings filter");
    }
    if (
      (await dialog
        .getByRole("radiogroup", { name: "Findings to include" })
        .count()) !== 1
    ) {
      throw new Error("the findings filter is not a named radiogroup");
    }

    // Switching refetches: the text moves to the resolved finding.
    await filter.getByRole("radio", { name: "Resolved", exact: true }).click();
    await prompt
      .filter({ hasText: "Wasteful duplicate call" })
      .waitFor({ timeout: 15000 });
    if ((await prompt.textContent()).includes("the loop skips the last element")) {
      throw new Error("the resolved prompt still names the open finding");
    }

    // All carries both rows and its own coverage count.
    await filter.getByRole("radio", { name: "All", exact: true }).click();
    await dialog.getByText("Coverage: 2 of 2 findings shown.").waitFor({ timeout: 15000 });
    const all = await prompt.textContent();
    for (const headline of [
      "the loop skips the last element",
      "Wasteful duplicate call",
    ]) {
      if (!all.includes(headline)) throw new Error(`the all prompt is missing "${headline}"`);
    }

    await dialog.getByRole("button", { name: "Copy prompt", exact: true }).click();
    await dialog.getByText("Copied to the clipboard.").waitFor({ timeout: 5000 });
    // The notice alone only proves the button fired. The clipboard must
    // hold the prompt on screen, for the filter that is on screen.
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    if (copied !== all) {
      throw new Error("the clipboard does not hold the prompt that is shown");
    }
  });

  I.seeNoConsoleErrors();
});

Feature("Run detail tabs");

Scenario("findings and telemetry tabs load without an error boundary", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99?tab=findings" });
  I.dontSeeElement("[data-boop-shell] [role='alert']");
  I.waitForText("clarity-patterns", 15);

  await openTenant(I, { path: "/runs/run-99?tab=telemetry" });
  I.dontSeeElement("[data-boop-shell] [role='alert']");
  I.waitForText("Total tokens", 15);
  I.see("6,000");
  I.see("$0.4200");
});

Scenario("the run prompt dialog shows the actionable prompt", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99" });
  I.waitForText("Review summary", 20);
  I.click({ role: "button", name: "Prompt agent", exact: true });

  await I.usePlaywrightTo("the run prompt opens", async ({ page }) => {
    const dialog = page.getByRole("dialog", { name: "Prompt agent" });
    await dialog
      .locator("pre")
      .filter({ hasText: "Vague phrasing" })
      .waitFor({ timeout: 15000 });
    await dialog.getByText("Coverage: 1 of 1 finding shown.").waitFor();
    // The hint is the CLI command for this run, default include.
    await dialog.getByText("boop runs prompt run-99").waitFor();
    // The run scope keeps the actionables: no lifecycle filter at all.
    // The locator is the label, not a role, so it cannot pass vacuously
    // on a role this dialog never renders; the PR scenario's positive
    // control proves the same locator does match when the filter exists.
    if ((await dialog.getByLabel("Findings to include").count()) !== 0) {
      throw new Error("the run dialog offered a state filter");
    }
  });

  I.seeNoConsoleErrors();
});

Feature("Tenant responsive");

Scenario("the rail collapses on tablet", async ({ I }) => {
  await openTenant(I, { path: "/home" });
  I.waitForElement("[data-boop-shell] aside", 30);
  I.resizeWindow(VIEWPORTS.tablet.width, VIEWPORTS.tablet.height);

  await I.usePlaywrightTo("check rail width and overflow", async ({ page }) => {
    const width = await page
      .locator("[data-boop-shell] aside")
      .first()
      .evaluate((el) => getComputedStyle(el).width);
    if (width !== "60px") throw new Error(`rail width is ${width}`);
    const overflow = await page.evaluate(() => {
      const de = document.documentElement;
      return de.scrollWidth - de.clientWidth;
    });
    if (overflow > 1) throw new Error(`page scrolls ${overflow}px sideways`);
  });
});

Scenario("phone uses bottom nav and stops scrolling sideways", async ({ I }) => {
  await openTenant(I, { path: "/home" });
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
