import { openTenant, seeTextLoose } from "./support.js";

/**
 * Tenant interactions beyond rendering: the audit event dialog, the
 * write-only secret field, the destructive repo/member confirmations,
 * the per-row member role change, and the setup editor's disabled
 * sample-PR action.
 *
 * Destructive writes are observed through Playwright route interception
 * where the mock does not persist, so the fixture keeps its shape for
 * the rest of the suite.
 */

async function waitFor(I, predicate, label, timeoutMs = 10000) {
  await I.usePlaywrightTo(`wait for ${label}`, async () => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!predicate()) throw new Error(`timed out waiting for ${label}`);
  });
}

/**
 * Hold every DELETE matching `routePattern` until `release()` is called,
 * and let `settled()` wait for those requests to actually continue.
 *
 * The hold lets a spec assert on the busy dialog without racing the
 * response. Cleanup has to cover three orderings:
 *
 * - a request that is parked: `release()` unblocks it and `settled()`
 *   waits for its continue;
 * - a request that arrives after cleanup: `released` makes the handler
 *   skip the hold instead of blocking on a promise nothing will resolve;
 * - overlapping requests: each parks separately, so one release frees
 *   them all instead of stranding the earlier ones on a resolver that a
 *   later arrival replaced.
 *
 * `settled()` waits only while something is in flight, so it cannot hang
 * when there is nothing to wait for.
 */
function holdDeletes(I, routePattern) {
  // One resolver per request waiting for the release.
  const parked = [];
  let released = false;
  let inFlight = 0;
  let markQuiet;
  const quiet = new Promise((resolve) => {
    markQuiet = resolve;
  });

  I.mockRoute(routePattern, async (route) => {
    if (route.request().method() !== "DELETE") {
      await route.continue();
      return;
    }
    inFlight += 1;
    if (!released) {
      await new Promise((resolve) => {
        parked.push(resolve);
      });
    }
    try {
      await route.continue();
    } finally {
      // Signal even if the continue rejects, so cleanup cannot hang.
      inFlight -= 1;
      if (inFlight === 0) markQuiet();
    }
  });

  return {
    release() {
      released = true;
      for (const resolve of parked.splice(0)) resolve();
    },
    async settled() {
      if (inFlight > 0) await quiet;
    },
  };
}

Feature("Tenant audit detail");

Scenario("a row opens the event dialog and Close dismisses it", async ({ I }) => {
  await openTenant(I, { path: "/audit" });
  await seeTextLoose(I, "3 total");

  I.click('tr:has-text("repo.add")');
  I.seeElement('[role="dialog"][aria-label="Audit event detail"]');
  await seeTextLoose(I, "Actor:");
  await seeTextLoose(I, "user:5151");
  await seeTextLoose(I, "qubitquilt/boop");
  await seeTextLoose(I, '"owner":"qubitquilt"');

  I.click({ role: "button", name: "Close", exact: true });
  await I.usePlaywrightTo("the dialog is gone", async ({ page }) => {
    await page
      .getByRole("dialog", { name: "Audit event detail" })
      .waitFor({ state: "detached", timeout: 5000 });
  });
});

Scenario("a filter with no matches renders the honest empty state", async ({ I }) => {
  await openTenant(I, { path: "/audit" });
  await seeTextLoose(I, "3 total");

  I.fillField('input[placeholder="action (exact, e.g. repo.add)"]', "nope");
  await seeTextLoose(I, "0 total");
  await seeTextLoose(I, "No audit rows match the filters.");
  I.seeNoConsoleErrors();
});

Feature("Tenant secrets write");

Scenario("replacing the key reports the new fingerprint and clears the box", async ({ I }) => {
  await openTenant(I, { path: "/settings/secrets" });
  await seeTextLoose(I, "Current: 9f2c1a7b3d4e");

  I.fillField('input[type="password"]', "sk-or-v1-test-value");
  I.click({ role: "button", name: "Replace", exact: true });
  await seeTextLoose(I, "Key stored (fingerprint new1234567890).");

  const left = await I.grabValueFrom('input[type="password"]');
  if (left !== "") throw new Error(`secret box still holds "${left}"`);
  I.seeNoConsoleErrors();
});

Feature("Tenant repo writes");

Scenario("resync posts for the selected row", async ({ I }) => {
  await openTenant(I, { path: "/settings/repos" });
  await seeTextLoose(I, "2 onboarded");

  let resynced = null;
  I.mockRoute("**/api/tenants/acme/repos/**/resync", (route) => {
    resynced = route.request().url();
    route.continue();
  });

  I.click({ role: "button", name: "Resync", exact: true });
  await waitFor(I, () => resynced !== null, "the resync POST");
  if (!resynced.includes("qubitquilt/boop")) {
    throw new Error(`resync went to ${resynced}`);
  }
});

Scenario("remove explains its impact and cancel keeps the row", async ({ I }) => {
  await openTenant(I, { path: "/settings/repos" });
  await seeTextLoose(I, "2 onboarded");

  // The mock answers a DELETE with 204 without dropping the row, so
  // "the row is still visible" would pass even if Cancel had written.
  // Count the destructive call instead: confirmation is what permits it.
  let deletes = 0;
  I.mockRoute("**/api/tenants/acme/repos/**", (route) => {
    if (route.request().method() === "DELETE") deletes += 1;
    route.continue();
  });

  I.click({ role: "button", name: "Remove", exact: true });
  await seeTextLoose(I, "Remove qubitquilt/boop?");
  await seeTextLoose(I, "New reviews will stop for this repository immediately.");
  if (deletes !== 0) throw new Error(`DELETE sent before confirmation (${deletes})`);

  I.click({ role: "button", name: "Cancel", exact: true });
  I.see("qubitquilt/boop");
  // A write racing the dismissal would land just after the click.
  await I.usePlaywrightTo("settle after cancel", async ({ page }) => {
    await page.waitForTimeout(750);
  });
  if (deletes !== 0) throw new Error(`DELETE sent after cancel (${deletes})`);
});

Scenario("a failed removal reports the error inside the open dialog", async ({ I }) => {
  await openTenant(I, { path: "/settings/repos" });
  await seeTextLoose(I, "2 onboarded");

  I.mockRoute("**/api/tenants/acme/repos/**", (route) =>
    route.continue({
      headers: { ...route.request().headers(), "x-boop-fail-delete": "500" },
    }),
  );
  I.click({ role: "button", name: "Remove", exact: true });
  await seeTextLoose(I, "Remove qubitquilt/boop?");
  I.click({ role: "button", name: "Remove repository", exact: true });

  // The review's F2: the failure used to render on the page behind the
  // overlay. Scope the assertion to the dialog so "visible somewhere"
  // cannot pass.
  await I.usePlaywrightTo("the dialog shows the failure", async ({ page }) => {
    await page
      .getByRole("dialog")
      .getByText("We could not remove this repository. Try again.")
      .waitFor({ timeout: 10000 });
  });
});

Scenario("the repo dialog cannot be dismissed while a removal is in flight", async ({ I }) => {
  await openTenant(I, { path: "/settings/repos" });
  await seeTextLoose(I, "2 onboarded");

  // Hold the DELETE until the assertions release it. A fixed delay races
  // the busy-state wait: on a slow run the request can finish before
  // Escape lands and the dialog closes for the right reason instead of
  // the one being pinned.
  const held = holdDeletes(I, "**/api/tenants/acme/repos/**");

  try {
    I.click({ role: "button", name: "Remove", exact: true });
    await seeTextLoose(I, "Remove qubitquilt/boop?");
    I.click({ role: "button", name: "Remove repository", exact: true });

    await I.usePlaywrightTo("escape does not close the busy dialog", async ({ page }) => {
      const dialog = page.getByRole("dialog");
      await dialog
        .getByRole("button", { name: "Removing…" })
        .waitFor({ timeout: 5000 });
      const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
      if (!(await cancel.isDisabled())) {
        throw new Error("Cancel is enabled while the removal is in flight");
      }
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      if (!(await dialog.isVisible())) {
        throw new Error("Escape closed the dialog while the removal was in flight");
      }
    });
  } finally {
    // Let the removal finish and wait for a request that is already
    // parked, so nothing stays pending into the next scenario.
    held.release();
    await held.settled();
  }

  // The released state is what lets a late route callback skip the hold,
  // and it has no other observer: if `released` regressed, this second
  // DELETE would park until the suite timeout instead of failing here.
  // Assert it completes inside a bounded window.
  I.click({ role: "button", name: "Remove", exact: true });
  await seeTextLoose(I, "Remove qubitquilt/boop?");
  I.click({ role: "button", name: "Remove repository", exact: true });
  await I.usePlaywrightTo(
    "a released hold does not park the next DELETE",
    async ({ page }) => {
      await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5000 });
    },
  );
});

Scenario("accepting the removal sends the DELETE", async ({ I }) => {
  await openTenant(I, { path: "/settings/repos" });
  await seeTextLoose(I, "2 onboarded");

  let removed = null;
  I.mockRoute("**/api/tenants/acme/repos/**", (route) => {
    if (route.request().method() === "DELETE") {
      removed = route.request().url();
    }
    route.continue();
  });
  I.click({ role: "button", name: "Remove", exact: true });
  await seeTextLoose(I, "Remove qubitquilt/boop?");
  I.click({ role: "button", name: "Remove repository", exact: true });
  await waitFor(I, () => removed !== null, "the repo DELETE");
  if (!removed.includes("qubitquilt/boop")) {
    throw new Error(`DELETE went to ${removed}`);
  }
  I.seeNoConsoleErrors();
});

Feature("Tenant member writes");

Scenario("removing a member requires an explicit confirmation", async ({ I }) => {
  await openTenant(I, { path: "/settings/members" });
  await seeTextLoose(I, "2 on this workspace");

  // Same gap as the repo row: the mock does not drop the row on a
  // DELETE, so only the request count proves Cancel wrote nothing.
  let deletes = 0;
  I.mockRoute("**/api/tenants/acme/members/**", (route) => {
    if (route.request().method() === "DELETE") deletes += 1;
    route.continue();
  });

  I.click("table tbody tr:nth-child(2) button");
  await seeTextLoose(I, "Remove @pug-friend?");
  await seeTextLoose(I, "They will lose access to this workspace.");
  if (deletes !== 0) throw new Error(`DELETE sent before confirmation (${deletes})`);

  I.click({ role: "button", name: "Cancel", exact: true });
  I.see("@pug-friend");
  await I.usePlaywrightTo("settle after cancel", async ({ page }) => {
    await page.waitForTimeout(750);
  });
  if (deletes !== 0) throw new Error(`DELETE sent after cancel (${deletes})`);
});

Scenario("a failed member removal reports the error inside the open dialog", async ({ I }) => {
  await openTenant(I, { path: "/settings/members" });
  await seeTextLoose(I, "2 on this workspace");

  I.mockRoute("**/api/tenants/acme/members/**", (route) =>
    route.continue({
      headers: { ...route.request().headers(), "x-boop-fail-delete": "500" },
    }),
  );
  I.click("table tbody tr:nth-child(2) button");
  await seeTextLoose(I, "Remove @pug-friend?");
  I.click({ role: "button", name: "Remove member", exact: true });

  // The review's F1: the row removal took its error from the page-level
  // status, which the overlay hides. It now belongs to the dialog.
  await I.usePlaywrightTo("the dialog shows the failure", async ({ page }) => {
    await page
      .getByRole("dialog")
      .getByText("We could not remove this member. Try again.")
      .waitFor({ timeout: 10000 });
  });
});

Scenario("a last-admin refusal keeps its explanation inside the dialog", async ({ I }) => {
  await openTenant(I, { path: "/settings/members" });
  await seeTextLoose(I, "2 on this workspace");

  // The receiver's last-admin guard answers 409, and the page has a
  // dedicated explanation for it. A 500 spec never reaches that branch,
  // so pin it separately.
  I.mockRoute("**/api/tenants/acme/members/**", (route) =>
    route.continue({
      headers: { ...route.request().headers(), "x-boop-fail-delete": "409" },
    }),
  );
  I.click("table tbody tr:nth-child(2) button");
  await seeTextLoose(I, "Remove @pug-friend?");
  I.click({ role: "button", name: "Remove member", exact: true });

  await I.usePlaywrightTo("the dialog explains the refusal", async ({ page }) => {
    await page
      .getByRole("dialog")
      .getByText(
        "This member cannot be removed because the workspace needs at least one admin.",
      )
      .waitFor({ timeout: 10000 });
  });
});

Scenario("the dialog cannot be dismissed while a removal is in flight", async ({ I }) => {
  await openTenant(I, { path: "/settings/members" });
  await seeTextLoose(I, "2 on this workspace");

  // Hold the DELETE until the assertions release it, the way the repo
  // twin does. Dismissing here used to close the only surface that can
  // report a later failure.
  const held = holdDeletes(I, "**/api/tenants/acme/members/**");

  try {
    I.click("table tbody tr:nth-child(2) button");
    await seeTextLoose(I, "Remove @pug-friend?");
    I.click({ role: "button", name: "Remove member", exact: true });

    await I.usePlaywrightTo("escape does not close the busy dialog", async ({ page }) => {
      const dialog = page.getByRole("dialog");
      await dialog
        .getByRole("button", { name: "Removing…" })
        .waitFor({ timeout: 5000 });
      const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
      if (!(await cancel.isDisabled())) {
        throw new Error("Cancel is enabled while the removal is in flight");
      }
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      if (!(await dialog.isVisible())) {
        throw new Error("Escape closed the dialog while the removal was in flight");
      }
    });
  } finally {
    // Let the removal finish and wait for a request that is already
    // parked, so nothing stays pending into the next scenario.
    held.release();
    await held.settled();
  }
});

Scenario("changing a member's role PATCHes that member", async ({ I }) => {
  await openTenant(I, { path: "/settings/members" });
  await seeTextLoose(I, "2 on this workspace");

  let patch = null;
  I.mockRoute("**/api/tenants/acme/members/**", (route) => {
    if (route.request().method() === "PATCH") {
      patch = {
        url: route.request().url(),
        body: route.request().postDataJSON(),
      };
    }
    route.continue();
  });

  await I.usePlaywrightTo("change the member row's role", async ({ page }) => {
    await page
      .locator("table tbody tr")
      .nth(1)
      .locator("select")
      .selectOption("admin");
  });
  await waitFor(I, () => patch !== null, "the member PATCH");
  if (!patch.url.endsWith("/members/5151")) {
    throw new Error(`PATCH went to ${patch.url}`);
  }
  if (patch.body.role !== "admin") {
    throw new Error(`PATCH body is ${JSON.stringify(patch.body)}`);
  }
  I.seeNoConsoleErrors();
});

Feature("Tenant setup editor");

Scenario("the sample-PR action stays disabled until an endpoint exists", async ({ I }) => {
  await openTenant(I, { path: "/settings/setup" });
  await seeTextLoose(I, ".boop/setup.yaml");
  await I.usePlaywrightTo("the sample-PR button is disabled", async ({ page }) => {
    const button = page.getByRole("button", { name: "Test on a sample PR" });
    if (!(await button.isDisabled())) {
      throw new Error("the sample-PR action is enabled without a supporting endpoint");
    }
  });
});
