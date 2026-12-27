import {
  clickUntilUrl,
  expectTokenColor,
  openTenant,
  seeTextLoose,
} from "./support.js";

/**
 * The tenant settings surface: the index plus every section the sidebar
 * links to. The fixture now carries a value for each field, so a page
 * that silently drops its document (or renders an error branch) fails
 * here instead of passing on an empty default.
 */

const SETTINGS_SECTIONS = [
  "persona",
  "models",
  "skills",
  "budget",
  "runner",
  "setup",
  "secrets",
  "repos",
  "members",
];

Feature("Tenant settings index");

Scenario("every section is linked and a card routes into it", async ({ I }) => {
  await openTenant(I, { path: "/settings" });
  await seeTextLoose(I, "Configure this workspace");
  for (const slug of SETTINGS_SECTIONS) {
    I.seeElement(`a[href="/t/acme/settings/${slug}"]`);
  }
  I.see("Shape tone, vocabulary, and team-specific guidance.");
  I.see("Set a monthly cap and over-cap behavior.");

  await clickUntilUrl(
    I,
    'a[href="/t/acme/settings/models"]',
    /\/t\/acme\/settings\/models$/,
  );
  await seeTextLoose(I, "Per-stage models");
  I.seeNoConsoleErrors();
});

Scenario("the sidebar marks the active settings section", async ({ I }) => {
  for (const slug of ["budget", "runner", "repos"]) {
    await openTenant(I, { path: `/settings/${slug}` });
    I.waitForElement("[data-boop-shell]", 30);
    // The colour is compared against the token, not a hex: the
    // palette moves, and a hex in the test goes stale with it.
    await expectTokenColor(I, '[data-testid="boop-nav-settings"]', "--boop-fg-strong");
  }
});

Feature("Budget settings");

Scenario("the saved budget and the month's spend render", async ({ I }) => {
  await openTenant(I, { path: "/settings/budget" });
  await seeTextLoose(I, "Usage this month");
  // The KPI block fills after the client fetch; waiting for the spend
  // line proves both the KPI and the budget subtitle are rendered.
  await seeTextLoose(I, "$41.20 spent · 21% of the configured budget");
  I.see("Budget $200.00");
  await seeTextLoose(I, "Monthly spend limit");
  await seeTextLoose(I, "Alert threshold");

  await I.usePlaywrightTo("the fields load the stored budget", async ({ page }) => {
    await page.waitForFunction(
      () => {
        const numbers = document.querySelectorAll('input[type="number"]');
        return (
          numbers.length >= 2 &&
          numbers[0].value === "200" &&
          numbers[1].value === "80"
        );
      },
      { timeout: 15000 },
    );
    const behavior = await page.getByRole("combobox", { name: "When the limit is reached" }).innerText();
    if (!behavior.includes("Pause reviews")) throw new Error(`on-cap behavior is ${behavior}`);
  });
  I.seeNoConsoleErrors();
});

Scenario("saving the budget reports the next-submit gate", async ({ I }) => {
  await openTenant(I, { path: "/settings/budget" });
  await seeTextLoose(I, "$41.20 spent");
  I.click({ role: "button", name: "Save budget", exact: true });
  await seeTextLoose(
    I,
    "Budget saved. The new cap applies to incoming review requests.",
  );
  I.seeNoConsoleErrors();
});

Scenario("an invalid cap is rejected before the PATCH", async ({ I }) => {
  await openTenant(I, { path: "/settings/budget" });
  await I.usePlaywrightTo("wait for the stored cap", async ({ page }) => {
    await page.waitForFunction(
      () => document.querySelector('input[type="number"]')?.value === "200",
      { timeout: 15000 },
    );
  });
  I.fillField('input[type="number"] >> nth=0', "-1");
  I.click({ role: "button", name: "Save budget", exact: true });
  await seeTextLoose(I, "monthly_usd_cap");
  I.dontSee("Budget saved.");
});

Feature("Models settings");

/** Wait until the models screen has merged the stored config. */
async function waitForModels(I) {
  await I.usePlaywrightTo("wait for the stored stage overrides", async ({ page }) => {
    await page.waitForFunction(
      () => {
        const first = document.querySelector('input:not([type])');
        return first?.value === "anthropic/claude-3.5-sonnet";
      },
      { timeout: 15000 },
    );
  });
}

Feature("Models settings");

Scenario("the saved stage overrides load into their rows", async ({ I }) => {
  await openTenant(I, { path: "/settings/models" });
  await seeTextLoose(I, "Per-stage models");
  for (const stage of ["walkthrough", "classify", "experts:deep", "ste-polisher"]) {
    I.see(stage);
  }
  await waitForModels(I);
  await I.usePlaywrightTo("read the walkthrough and deep rows", async ({ page }) => {
    const models = await page
      .locator('input:not([type])')
      .evaluateAll((nodes) => nodes.map((n) => n.value));
    if (models[0] !== "anthropic/claude-3.5-sonnet") {
      throw new Error(`walkthrough model is ${models[0]}`);
    }
    const numbers = await page
      .locator('input[type="number"]')
      .evaluateAll((nodes) => nodes.map((n) => n.value));
    if (numbers[0] !== "0.2") throw new Error(`walkthrough temperature is ${numbers[0]}`);
    // Two numeric inputs per stage; experts:deep is the sixth stage, so
    // its max-tokens box is index 11.
    if (numbers[11] !== "8000") throw new Error(`deep max tokens is ${numbers[11]}`);
  });
  I.seeNoConsoleErrors();
});

Scenario("a connection probe reports the model metadata", async ({ I }) => {
  await openTenant(I, { path: "/settings/models" });
  await waitForModels(I);
  I.click({ role: "button", name: "Test connection", exact: true });
  await seeTextLoose(I, "Anthropic: Claude 3.5 Sonnet · 200k ctx · in $3.00/Mtok");
});

Scenario("saving the model document reports the next Job", async ({ I }) => {
  await openTenant(I, { path: "/settings/models" });
  await waitForModels(I);
  I.click({ role: "button", name: "Save models", exact: true });
  await seeTextLoose(I, "Saved. New review jobs will use these settings.");
  I.seeNoConsoleErrors();
});

Scenario("an out-of-range temperature is rejected on save", async ({ I }) => {
  await openTenant(I, { path: "/settings/models" });
  await waitForModels(I);
  I.fillField('input[type="number"] >> nth=0', "3");
  I.click({ role: "button", name: "Save models", exact: true });
  await I.usePlaywrightTo("the validation error names the temperature path", async ({ page }) => {
    await page.waitForFunction(
      () => /0\.temperature:/.test(document.body.innerText),
      { timeout: 15000 },
    );
  });
  I.dontSee("Saved. New review jobs");
});

Feature("Persona settings");

/** Wait until the stored persona and addendum have merged in. */
async function waitForPersona(I) {
  await I.usePlaywrightTo("wait for the stored addendum", async ({ page }) => {
    await page.waitForFunction(
      () => document.querySelector("textarea")?.value === "Lead with the finding.",
      { timeout: 15000 },
    );
  });
}

Scenario("the picker and the addendum load the stored persona", async ({ I }) => {
  await openTenant(I, { path: "/settings/persona" });
  await waitForPersona(I);
  await seeTextLoose(I, "Choose the review voice available on your team plan.");
  I.see("Plain spoken");
  I.see("Warm mentor");
  await I.usePlaywrightTo("the stored persona is selected", async ({ page }) => {
    const checked = await page
      .locator('input[name="persona"]:checked')
      .getAttribute("value");
    if (checked !== "plain-spoken") throw new Error(`selected persona is ${checked}`);
  });
  await seeTextLoose(I, "use use instead of utilize");
  const notes = await I.grabValueFrom("textarea");
  if (notes !== "Lead with the finding.") {
    throw new Error(`notes editor holds "${notes}"`);
  }
  I.see("22/2000");
  I.seeNoConsoleErrors();
});

Scenario("a forbidden term chips, then removes", async ({ I }) => {
  await openTenant(I, { path: "/settings/persona" });
  await waitForPersona(I);
  await seeTextLoose(I, "Forbidden terms");
  I.fillField('input[placeholder="add a term…"]', "leverage");
  I.pressKey("Enter");
  await seeTextLoose(I, "leverage");
  I.seeElement({ role: "button", name: "remove leverage", exact: true });

  I.click({ role: "button", name: "remove leverage", exact: true });
  await I.usePlaywrightTo("the chip is gone", async ({ page }) => {
    await page
      .getByRole("button", { name: "remove leverage" })
      .waitFor({ state: "detached", timeout: 5000 });
  });
});

Scenario("a vocabulary pair is added to the rendered list", async ({ I }) => {
  await openTenant(I, { path: "/settings/persona" });
  await waitForPersona(I);
  await seeTextLoose(I, "Vocabulary overrides");
  I.fillField('input[placeholder="from"]', "colour");
  I.fillField('input[placeholder="to"]', "color");
  I.click({ role: "button", name: "add", exact: true });
  await seeTextLoose(I, "use color instead of colour");
});

Scenario("saving the persona reports the next runner Job", async ({ I }) => {
  await openTenant(I, { path: "/settings/persona" });
  await waitForPersona(I);
  I.click({ role: "button", name: "Save persona", exact: true });
  await seeTextLoose(I, "Saved. New review jobs will use this persona.");
  I.seeNoConsoleErrors();
});

Feature("Runner settings");

/** Wait until the stored image document has merged in. */
async function waitForRunner(I) {
  await I.usePlaywrightTo("wait for the stored runner image", async ({ page }) => {
    await page.waitForFunction(
      () => document.querySelector("input")?.value === "ghcr.io/qubitquilt/boop-runner",
      { timeout: 15000 },
    );
  });
}

Scenario("the image mode and resource values come from the config", async ({ I }) => {
  await openTenant(I, { path: "/settings/runner" });
  I.waitForText("Advanced execution overrides", 15);
  I.click({ role: "button", name: /Advanced execution overrides/ });
  await seeTextLoose(I, "Runner image");
  await waitForRunner(I);
  await seeTextLoose(I, "Current mode:");
  I.see("pinned digest");
  await I.usePlaywrightTo("the image and resource fields load", async ({ page }) => {
    const values = await page
      .locator("input")
      .evaluateAll((nodes) => nodes.map((n) => n.value));
    const want = [
      "ghcr.io/qubitquilt/boop-runner",
      "stable",
      "sha256:abc123def4567890",
      "500m",
      "1000m",
      "512Mi",
      "2Gi",
      "3600",
    ];
    for (let i = 0; i < want.length; i += 1) {
      if (values[i] !== want[i]) {
        throw new Error(`runner input ${i} is ${values[i]}, want ${want[i]}`);
      }
    }
  });
  I.seeNoConsoleErrors();
});

Scenario("each runner section saves independently", async ({ I }) => {
  await openTenant(I, { path: "/settings/runner" });
  I.waitForText("Advanced execution overrides", 15);
  I.click({ role: "button", name: /Advanced execution overrides/ });
  await waitForRunner(I);
  I.click({ role: "button", name: "Save image", exact: true });
  await seeTextLoose(I, "Runner image saved. New review jobs will use it.");
  I.click({ role: "button", name: "Save resources", exact: true });
  await seeTextLoose(I, "Resource settings saved. New review jobs will use them.");
  I.seeNoConsoleErrors();
});

Feature("Setup manifest settings");

/** Wait until the stored manifest has been stringified into the editor. */
async function waitForManifest(I) {
  await I.usePlaywrightTo("wait for the stored manifest", async ({ page }) => {
    await page.waitForFunction(
      () => document.querySelector("textarea")?.value.includes('"deps"'),
      { timeout: 15000 },
    );
  });
}

Scenario("the stored manifest validates", async ({ I }) => {
  await openTenant(I, { path: "/settings/setup" });
  await seeTextLoose(I, ".boop/setup.yaml");
  await waitForManifest(I);
  const text = await I.grabValueFrom("textarea");
  if (!text.includes('"version": 1') || !text.includes('"deps"')) {
    throw new Error(`setup editor holds:\n${text}`);
  }
  I.click({ role: "button", name: "Validate", exact: true });
  await seeTextLoose(I, "Manifest is valid.");
  I.seeNoConsoleErrors();
});

Scenario("an invalid manifest reports the field and blocks the save", async ({ I }) => {
  await openTenant(I, { path: "/settings/setup" });
  await waitForManifest(I);
  I.fillField("textarea", '{"version": 2, "setup": []}');
  I.click({ role: "button", name: "Validate", exact: true });
  await seeTextLoose(I, "1 problem(s)");
  I.see("$.version");
  await seeTextLoose(I, "version must be 1");

  I.click({ role: "button", name: "Save manifest", exact: true });
  await seeTextLoose(I, "Fix the validation errors before saving.");
});

Scenario("a valid manifest saves", async ({ I }) => {
  await openTenant(I, { path: "/settings/setup" });
  await waitForManifest(I);
  I.fillField("textarea", '{"version": 1, "setup": []}');
  I.click({ role: "button", name: "Save manifest", exact: true });
  await seeTextLoose(I, "Saved.");
});

Feature("Secrets settings");

Scenario("the stored key's fingerprint and write trail render", async ({ I }) => {
  await openTenant(I, { path: "/settings/secrets" });
  await seeTextLoose(I, "OpenRouter key (BYOK)");
  await seeTextLoose(I, "Current: 9f2c1a7b3d4e");
  await seeTextLoose(I, "Secret write trail");
  await seeTextLoose(I, "user:4242");
  await seeTextLoose(I, "openrouter");
  await seeTextLoose(I, "GitHub App credentials");
  I.seeNoConsoleErrors();
});

Feature("Repo settings");

Scenario("onboarded repos render with their provisioning state", async ({ I }) => {
  await openTenant(I, { path: "/settings/repos" });
  await seeTextLoose(I, "2 connected");
  I.see("qubitquilt/boop");
  I.see("higharc/product");
  I.seeElement({ role: "button", name: "Resync", exact: true });
  I.seeElement({ role: "button", name: "Remove", exact: true });
  I.seeNoConsoleErrors();
});

Scenario("adding a repo requires both path halves", async ({ I }) => {
  await openTenant(I, { path: "/settings/repos" });
  await seeTextLoose(I, "2 connected");
  await seeTextLoose(I, "Add a repo");
  I.click({ role: "button", name: "Add repo", exact: true });
  await seeTextLoose(I, "Enter both a GitHub owner and repository name.");
});

Scenario("a complete add hands off to provisioning", async ({ I }) => {
  await openTenant(I, { path: "/settings/repos" });
  await seeTextLoose(I, "2 connected");
  await seeTextLoose(I, "Add a repo");
  I.fillField('input[placeholder="owner"]', "pugquilt");
  I.fillField('input[placeholder="name"]', "toys");
  I.click({ role: "button", name: "Add repo", exact: true });
  await seeTextLoose(I, "Provisioning pugquilt/toys started");
});

Feature("Member settings");

Scenario("members render and the last admin is guarded", async ({ I }) => {
  await openTenant(I, { path: "/settings/members" });
  await seeTextLoose(I, "2 on this workspace");
  I.see("@michaelruelas");
  I.see("@pug-friend");

  await I.usePlaywrightTo("only the last admin is locked down", async ({ page }) => {
    const rows = page.locator("table tbody tr");
    const count = await rows.count();
    if (count !== 2) throw new Error(`expected 2 member rows, got ${count}`);
    // BOOP-478: the role select is the Radix Select (role=combobox),
    // the same primitive the budget page's on-cap behavior uses.
    const adminRole = rows.nth(0).getByRole("combobox", { name: /^Role for @/ });
    const memberRole = rows.nth(1).getByRole("combobox", { name: /^Role for @/ });
    if (!(await adminRole.isDisabled())) {
      throw new Error("the last admin's role can change");
    }
    if (await memberRole.isDisabled()) {
      throw new Error("a member's role select is disabled");
    }
    const adminRemove = rows.nth(0).getByRole("button", { name: "Remove", exact: true });
    const memberRemove = rows.nth(1).getByRole("button", { name: "Remove", exact: true });
    if (!(await adminRemove.isDisabled())) {
      throw new Error("the last admin can be removed");
    }
    if (await memberRemove.isDisabled()) {
      throw new Error("a member cannot be removed");
    }
  });
  I.seeNoConsoleErrors();
});

Scenario("inviting requires a login, then reports the invite", async ({ I }) => {
  await openTenant(I, { path: "/settings/members" });
  // The invite button is SSR markup; its handler mounts with hydration.
  // The row count only renders after the client fetch, so it proves the
  // page is interactive before the click.
  await seeTextLoose(I, "2 on this workspace");
  await seeTextLoose(I, "Invite a member");
  I.click({ role: "button", name: "Invite as member", exact: true });
  await seeTextLoose(I, "Enter a GitHub login to invite.");

  I.fillField('input[placeholder="GitHub login to invite"]', "new-pug");
  I.click({ role: "button", name: "Invite as member", exact: true });
  await seeTextLoose(I, "@new-pug invited as a member");
});
