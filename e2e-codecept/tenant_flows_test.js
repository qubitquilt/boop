import { openTenant, seeTextLoose } from "./support.js";
import { holdDeletes } from "./hold-deletes.mjs";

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
 * BOOP-475: the noise rules for the failed-request record, shared by the
 * scenarios that use it so a filter change lands in one place.
 *
 * A favicon failure and a prefetch abort are the dev server's churn.
 * Everything else is a regression the record has to see. A prefetch here
 * means exactly one thing: a request carrying the `Next-Router-Prefetch`
 * header Next sets on its router prefetches. The bare ERR_ABORTED code is
 * deliberately not enough — it also covers a genuinely aborted API or
 * asset request, which is what the record exists to catch. Chrome's
 * document-prefetch hint (`Sec-Purpose`) has no branch because nothing in
 * this app emits a document prefetch and page `fetch` cannot set the
 * header: an untestable branch is worse than a loud failure.
 */
function isFailureNoise(request) {
  if (/favicon/i.test(request.url())) return true;
  const text = request.failure()?.errorText ?? "";
  if (!text.includes("ERR_ABORTED")) return false;
  return request.headers()["next-router-prefetch"] === "1";
}

/**
 * Attach the failed-request listener and fill `record` with the failures
 * the filter kept, as `{ url, text }`. `seen`, when given, receives every
 * failed URL before the filter, so a scenario can prove an exempted event
 * actually happened instead of mistaking a miss for an exemption.
 */
function recordFailures(page, record, seen = null) {
  page.on("requestfailed", (request) => {
    seen?.push(request.url());
    if (isFailureNoise(request)) return;
    record.push({ url: request.url(), text: request.failure()?.errorText ?? "" });
  });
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
  await seeTextLoose(I, "2 connected");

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
  await seeTextLoose(I, "2 connected");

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
  await seeTextLoose(I, "2 connected");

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
  await seeTextLoose(I, "2 connected");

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

  // `settled()` covers the request the handler has seen; the dialog
  // closing is the browser's own acknowledgement that the response landed,
  // so teardown cannot race it. This runs only when the assertions above
  // passed.
  await I.usePlaywrightTo("the removal completes in the browser", async ({ page }) => {
    await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5000 });
  });
});

Scenario("accepting the removal sends the DELETE", async ({ I }) => {
  await openTenant(I, { path: "/settings/repos" });
  await seeTextLoose(I, "2 connected");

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

  // BOOP-478: the role column is the Radix Select — its trigger is a
  // button too, so the Remove button is reached through the actions
  // cell, the last one in the row.
  I.click("table tbody tr:nth-child(2) td:last-child button");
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
  I.click("table tbody tr:nth-child(2) td:last-child button");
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
  I.click("table tbody tr:nth-child(2) td:last-child button");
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
    I.click("table tbody tr:nth-child(2) td:last-child button");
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

  // `settled()` covers the request the handler has seen; the dialog
  // closing is the browser's own acknowledgement that the response landed,
  // so teardown cannot race it. This runs only when the assertions above
  // passed.
  await I.usePlaywrightTo("the removal completes in the browser", async ({ page }) => {
    await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5000 });
  });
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
    // BOOP-478: the role select is the Radix Select (role=combobox);
    // the trigger opens a portal list, and the option click is the
    // change. `locator("select").selectOption` does not apply.
    await page
      .locator("table tbody tr")
      .nth(1)
      .getByRole("combobox", { name: /^Role for @/ })
      .click();
    await page.getByRole("option", { name: "Admin", exact: true }).click();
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

Scenario("the setup editor exposes an honest template copy action", async ({ I }) => {
  await openTenant(I, { path: "/settings/setup" });
  await seeTextLoose(I, ".boop/setup.yaml");
  await I.usePlaywrightTo("clicking Copy template writes the editor manifest to the clipboard", async ({ page }) => {
    await page.evaluate(() => {
      window.__boopCopiedText = null;
      const clipboard = {
        writeText: async (text) => {
          window.__boopCopiedText = text;
        },
      };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: clipboard,
      });
    });
    const expected = await page.getByRole("textbox", { name: "Setup manifest" }).inputValue();
    const button = page.getByRole("button", { name: "Copy template" });
    await button.click();
    await page.getByText("Template copied to clipboard.").waitFor({ state: "visible", timeout: 5000 });
    const copied = await page.evaluate(() => window.__boopCopiedText);
    if (copied !== expected || !copied.includes("version")) {
      throw new Error(`expected copied template to match editor content (${JSON.stringify(expected.slice(0, 80))}), got ${JSON.stringify(copied)}`);
    }
  });
});

/**
 * BOOP-475: pick a rating and wait for Submit to enable.
 *
 * The dots and the button mount with hydration, so the first click can
 * be a no-op; re-clicking until the button reacts is what the rating
 * scenario in tenant_pages_test.js does for the same reason.
 */
async function rateFeedback(I, rating) {
  await I.usePlaywrightTo(`rate the review ${rating}/5`, async ({ page }) => {
    const submit = page.getByRole("button", { name: "Submit feedback", exact: true });
    const deadline = Date.now() + 15000;
    let lastErr = null;
    for (;;) {
      try {
        await page
          .getByRole("radio", { name: `Rate ${rating}`, exact: true })
          .click({ timeout: 3000 });
      } catch (err) {
        lastErr = err;
      }
      if (!(await submit.isDisabled())) return;
      if (Date.now() > deadline) {
        throw new Error(
          `submit stayed disabled after rating ${rating}${lastErr ? `: ${lastErr.message}` : ""}`,
        );
      }
      await page.waitForTimeout(150);
    }
  });
}

/** The feedback form root, the scope both badge checks run inside. */
function feedbackForm(page) {
  return page.getByTestId("feedback-form");
}

/**
 * Case-sensitive and end-anchored so it matches the badge's "Submitted"
 * and never the failure line's "Not submitted. Nothing was saved."
 * (lowercase there, and the sentence ends in "saved.").
 */
function submittedBadge(page) {
  return feedbackForm(page).getByText(/Submitted\s*$/);
}

/**
 * BOOP-475: the outcome assertions both submit-failure scenarios share.
 * The form must state the failure, claim neither success line, and keep
 * what the reader typed — whatever the receiver said or whether it
 * answered at all.
 */
async function seeFailedSubmit(I, comment) {
  I.seeElement('[data-testid="feedback-not-submitted"]');
  await I.usePlaywrightTo(
    "a failed submit claims nothing and loses nothing",
    async ({ page }) => {
      // The outcome line's text is part of the contract, not just its
      // presence: a testid landing on the wrong element would otherwise
      // pass.
      const outcome = await page.getByTestId("feedback-not-submitted").textContent();
      if (outcome !== "Not submitted. Nothing was saved.") {
        throw new Error(`the outcome line reads "${outcome}"`);
      }
      // The negative check is only meaningful with its scope present: a
      // renamed testid would match nothing and pass vacuously.
      if ((await feedbackForm(page).count()) === 0) {
        throw new Error("the feedback form root is missing");
      }
      if ((await submittedBadge(page).count()) > 0) {
        throw new Error("a failed submit rendered the submitted badge");
      }
      const success = "Feedback recorded. Thank you.";
      if ((await page.getByText(success, { exact: false }).count()) > 0) {
        throw new Error(`a failed submit rendered "${success}"`);
      }
      const kept = await page
        .locator('textarea[placeholder="What could be better?"]')
        .inputValue();
      if (kept !== comment) {
        throw new Error(`the comment was cleared on failure: "${kept}"`);
      }
    },
  );
}

/**
 * The retry assertions both submit-failure scenarios share. The submit
 * is part of the contract: the failure has to have reset the busy state,
 * or the button stays disabled and the second submit never runs. The
 * name says so because the call site performs a write.
 */
async function submitRetryAndSeeSuccess(I) {
  I.click({ role: "button", name: "Submit feedback", exact: true });
  await seeTextLoose(I, "Feedback recorded. Thank you.");
  await I.usePlaywrightTo("the retry reports success and clears the form", async ({ page }) => {
    if ((await page.getByTestId("feedback-not-submitted").count()) > 0) {
      throw new Error("the not-submitted line survived a successful retry");
    }
    if ((await submittedBadge(page).count()) === 0) {
      throw new Error("the retry did not render the success line");
    }
    const cleared = await page
      .locator('textarea[placeholder="What could be better?"]')
      .inputValue();
    if (cleared !== "") {
      throw new Error(`the form did not clear after the retry: "${cleared}"`);
    }
  });
}

Feature("Tenant feedback truth");

Scenario("a failed feedback submit reports the error and never the confirmation", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99?tab=feedback" });
  I.waitForElement('[data-testid="feedback-form"]', 20);
  await rateFeedback(I, 4);

  // The receiver refuses the write until `failing` flips. Before
  // BOOP-475 the tab swallowed this error, FeedbackForm's await
  // resolved, and the form painted a "Submitted" badge beside it.
  let failing = true;
  // `failing` is the retry toggle: while true the POST answers 500,
  // once false it passes through to the fixture's 201 handler.
  I.mockRoute("**/api/tenants/acme/runs/run-99/feedback", (route) => {
    if (route.request().method() !== "POST" || !failing) return route.continue();
    return route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "mock receiver: injected feedback failure" }),
    });
  });

  const comment = "the window ends one short";
  I.fillField('textarea[placeholder="What could be better?"]', comment);
  I.click({ role: "button", name: "Submit feedback", exact: true });

  // The tab's alert carries the receiver's answer.
  await seeTextLoose(I, "The receiver rejected the feedback (500).");
  await seeFailedSubmit(I, comment);

  // The retry is part of the contract the form's doc comment promises:
  // the next attempt clears the outcome line, and a write that lands
  // does claim the save and clear the form. Setting `failing` to false
  // lets the POST through to the fixture's 201 handler, so the submit
  // below is the retry.
  failing = false;
  await submitRetryAndSeeSuccess(I);

  // The 500 is the point of this scenario, and the browser logs every
  // failed response to the console; tolerate that one line so a real
  // page error (an unhandled rejection was the old bug's shape) still
  // fails the run.
  I.seeNoConsoleErrors("status of 500");
});

Scenario("a network failure reports the connection copy and never a save", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99?tab=feedback" });
  I.waitForElement('[data-testid="feedback-form"]', 20);
  await rateFeedback(I, 4);

  // Abort before the proxy: the fetch rejects with a TypeError instead
  // of a receiver status, so the tab takes its non-BoopApiError branch.
  // The 500 scenario above cannot reach that branch — this one pins the
  // connection copy and the same rethrow path. `failing` is the retry
  // toggle: while true the POST aborts, once false it passes through to
  // the fixture's 201 handler.
  let failing = true;
  I.mockRoute("**/api/tenants/acme/runs/run-99/feedback", (route) => {
    if (route.request().method() !== "POST" || !failing) return route.continue();
    return route.abort("connectionfailed");
  });

  // The record's noise rules live in isFailureNoise, used here and
  // exercised on every branch by the scenario below.
  const failedRequests = [];
  await I.usePlaywrightTo("watch for failed requests", async ({ page }) => {
    recordFailures(page, failedRequests);
  });

  const comment = "the branch must not name the implementation";
  I.fillField('textarea[placeholder="What could be better?"]', comment);
  I.click({ role: "button", name: "Submit feedback", exact: true });

  await seeTextLoose(
    I,
    "We could not send the feedback. Check your connection and try again.",
  );
  await seeFailedSubmit(I, comment);

  // The positive copy is not enough: a tab that rendered both the copy
  // and the raw rejection would pass the assertion above. What the
  // document hands the reader is text nodes and attribute values, hidden
  // ones included — innerText would miss both — from the title in <head>
  // down. Script and style bodies are the app's own code, not rendered
  // content, and a bundle ships strings like "TypeError" inside them, so
  // those subtrees are skipped.
  await I.usePlaywrightTo("no raw fetch text reaches the page", async ({ page }) => {
    const result = await page.evaluate(() => {
      const isScriptOrStyle = (el) =>
        el instanceof HTMLScriptElement || el instanceof HTMLStyleElement;
      const scan = (banned) => {
        const hits = new Set();
        for (const el of [
          document.documentElement,
          ...document.documentElement.querySelectorAll("*"),
        ]) {
          if (isScriptOrStyle(el)) continue;
          for (const name of el.getAttributeNames()) {
            for (const text of banned) {
              if (el.getAttribute(name)?.includes(text)) hits.add(text);
            }
          }
        }
        const walker = document.createTreeWalker(
          document.documentElement,
          NodeFilter.SHOW_TEXT,
        );
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const parent = node.parentElement;
          if (!parent || isScriptOrStyle(parent)) continue;
          for (const text of banned) {
            if (node.textContent?.includes(text)) hits.add(text);
          }
        }
        return [...hits].sort();
      };

      // Negative control: the scan has to fire on a planted text leak and a
      // planted attribute leak in <body>, on a planted attribute leak in
      // <head> — a root regressed to document.body would miss that one —
      // and stay quiet on a string that exists only inside a script
      // body. Without this, a walker that stopped matching or a root
      // that narrowed would keep the scenario green. The probes are
      // removed before anything else reads the page, and the probe
      // script carries type="text/plain" so the browser never runs it.
      const probe = document.createElement("p");
      probe.textContent = "TypeError";
      probe.setAttribute("title", "Failed to fetch");
      const probeMeta = document.createElement("meta");
      probeMeta.setAttribute("name", "boop-scan-probe");
      probeMeta.setAttribute("content", "net::ERR_BLOCKED_BY_CLIENT");
      const probeScript = document.createElement("script");
      probeScript.type = "text/plain";
      probeScript.textContent = "Unexpected token";
      document.body.append(probe, probeScript);
      document.head.append(probeMeta);
      const control = scan([
        "TypeError",
        "Failed to fetch",
        "Unexpected token",
        "net::ERR_BLOCKED_BY_CLIENT",
      ]);
      probe.remove();
      probeScript.remove();
      probeMeta.remove();

      // The three planted leaks must be found; the script-only one must
      // not be. No length check: a real page leak would also appear
      // here, and the real scan below reports it with its own message.
      const controlOk =
        control.includes("TypeError") &&
        control.includes("Failed to fetch") &&
        control.includes("net::ERR_BLOCKED_BY_CLIENT") &&
        !control.includes("Unexpected token");
      if (!controlOk) {
        return { controlFailed: true, control };
      }
      return {
        controlFailed: false,
        leaks: scan(["TypeError", "Failed to fetch"]),
      };
    });
    if (result.controlFailed) {
      throw new Error(
        `the leak scan failed its own control (found ${JSON.stringify(result.control)})`,
      );
    }
    if (result.leaks.length > 0) {
      throw new Error(`the page shows raw error text: ${result.leaks.join(", ")}`);
    }
  });

  // The retry after a dropped connection is the path a user takes: the
  // failure has to have reset the busy state for the second submit to
  // run at all. Setting `failing` to false makes the submit below the
  // retry.
  failing = false;
  await submitRetryAndSeeSuccess(I);

  // Two different guards cover a retry-phase failure, and they catch
  // different cases. If the route regressed into aborts, the retry POST
  // never lands and submitRetryAndSeeSuccess fails first at its success
  // wait — this step does not run for that case. What this step catches
  // is a request that fails without taking the form down: an unrelated
  // asset or API call failing in either phase lands in the record and
  // trips the count or the URL.
  await I.usePlaywrightTo("the aborted POST is the only failed request", async () => {
    const [failedRequest] = failedRequests;
    if (!failedRequest) {
      throw new Error("the scenario recorded no failed request");
    }
    if (failedRequests.length !== 1) {
      throw new Error(
        `expected only the feedback POST to fail, got ${JSON.stringify(failedRequests)}`,
      );
    }
    if (!failedRequest.url.includes("/runs/run-99/feedback")) {
      throw new Error(`the failed request was ${failedRequest.url}`);
    }
    if (failedRequest.text !== "net::ERR_CONNECTION_FAILED") {
      throw new Error(`the failure text was ${failedRequest.text}`);
    }
  });

  // The aborted request is the one console line this scenario expects:
  // Chromium logs it as net::ERR_CONNECTION_FAILED. The argument is a
  // tolerance, not an assertion: it lets any console error whose text
  // contains that code through, whatever request logged it — the
  // requestfailed record above is what ties the failure to the feedback
  // POST. The tolerance exists so the abort's own line does not fail
  // the no-errors check; a wrong string here fails loudly, never
  // vacuously.
  I.seeNoConsoleErrors("net::ERR_CONNECTION_FAILED");
});

Feature("Tenant failed-request record");

Scenario("the record exempts favicon and prefetch aborts and counts the rest", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-99?tab=feedback" });
  I.waitForElement('[data-testid="feedback-form"]', 20);

  // `seenFailures` proves every abort reached the listener;
  // `recordedFailures` is what the shared filter kept. Without the first
  // list, a filter that dropped every abort would look the same as a
  // working exemption.
  const seenFailures = [];
  const recordedFailures = [];
  await I.usePlaywrightTo("record failures through the shared filter", async ({ page }) => {
    recordFailures(page, recordedFailures, seenFailures);
  });

  // Three aborted requests from the page, one per rule the filter has:
  // the plain one must be counted; the favicon URL and the request
  // carrying Next's prefetch header must be exempt. Each probe is parked
  // in Playwright's routing and only aborted after its dispatch event, so
  // neither a missing request nor a fast local response can end it before
  // the abort — a finished request never fires requestfailed.
  await I.usePlaywrightTo("abort one plain request and two exempt ones", async ({ page }) => {
    const dispatched = (marker) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          page.off("request", onRequest);
          reject(new Error(`${marker} was never dispatched`));
        }, 5000);
        const onRequest = (request) => {
          if (!request.url().includes(marker)) return;
          clearTimeout(timer);
          page.off("request", onRequest);
          resolve();
        };
        page.on("request", onRequest);
      });

    const abortAfterDispatch = async (path, headers) => {
      const marker = path.slice(path.indexOf("probe="));
      // No continue, no fulfill: the abort is what ends this request.
      await page.route(`**/*${marker}`, () => new Promise(() => {}));
      const seenRequest = dispatched(path);
      await page.evaluate(
        ({ path, headers }) => {
          const controller = new AbortController();
          window.__boopProbes = window.__boopProbes ?? {};
          window.__boopProbes[path] = {
            controller,
            settled: fetch(path, {
              signal: controller.signal,
              headers,
            }).catch(() => {}),
          };
        },
        { path, headers },
      );
      await seenRequest;
      await page.evaluate(async ({ path }) => {
        const probe = window.__boopProbes[path];
        probe.controller.abort();
        await probe.settled;
        delete window.__boopProbes[path];
      }, { path });
    };

    await abortAfterDispatch("/api/tenants/acme/config?probe=plain", {});
    await abortAfterDispatch("/api/tenants/acme/kpis?probe=router", {
      "Next-Router-Prefetch": "1",
    });
    await abortAfterDispatch("/favicon.ico?probe=favicon", {});
  });

  const markers = ["probe=plain", "probe=router", "probe=favicon"];
  await I.usePlaywrightTo("only the plain abort reached the record", async () => {
    const sawEveryAbort = () =>
      markers.every((marker) => seenFailures.some((url) => url.includes(marker)));
    const deadline = Date.now() + 5000;
    while (!sawEveryAbort() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!sawEveryAbort()) {
      throw new Error(`the listener missed an abort: ${JSON.stringify(seenFailures)}`);
    }

    // Scoped to the probes: an unrelated failure elsewhere on the page
    // has its own guard in the feedback scenario, and listing it here
    // would point the message away from the filter.
    const recorded = recordedFailures.filter((failure) =>
      failure.url.includes("probe="),
    );
    if (recorded.length !== 1) {
      throw new Error(
        `expected only the plain abort in the record, got ${JSON.stringify(recorded)}`,
      );
    }
    if (!recorded[0].url.includes("probe=plain")) {
      throw new Error(`the recorded abort was ${recorded[0].url}`);
    }
    if (!recorded[0].text.includes("ERR_ABORTED")) {
      throw new Error(`the recorded failure was ${recorded[0].text}`);
    }
  });

  // Aborted fetches log ERR_ABORTED, which the console helper already
  // treats as noise.
  I.seeNoConsoleErrors();
});

Feature("Tenant settings loading states");

Scenario("members show a loading skeleton until the list arrives", async ({ I }) => {
  // Park the list fetch: the fixture answers instantly, so without a
  // hold the loading state can be over before the first assertion.
  let release;
  const parked = new Promise((resolve) => {
    release = resolve;
  });
  I.mockRoute("**/api/tenants/acme/members", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await parked;
    return route.continue();
  });

  try {
    await openTenant(I, { path: "/settings/members" });

    // The skeleton is the only thing on the table surface, and the
    // header must not assert a count the data has not produced.
    I.seeElement('[aria-busy="true"][aria-label="Loading members"]');
    await seeTextLoose(I, "Loading…");
    if ((await I.grabTextFrom("body")).includes("No members yet.")) {
      throw new Error("the empty state rendered before the list loaded");
    }
  } finally {
    release();
  }

  // Only a successful load may produce the rows and the count.
  await seeTextLoose(I, "2 on this workspace");
  I.see("@michaelruelas");
  I.seeNoConsoleErrors();
});

Feature("Tenant not-found surface");

Scenario("an unknown run renders the branded 404", async ({ I }) => {
  await openTenant(I, { path: "/runs/run-unknown" });
  await seeTextLoose(I, "This page is not here");
  I.seeElement({ role: "link", name: "Go to sign in" });
  I.seeNoConsoleErrors();
});
