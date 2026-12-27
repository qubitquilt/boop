import { seeTextLoose, SURFACES } from "./support.js";

/**
 * The public surfaces: the marketing site, the signup funnel, and the
 * two sign-in entries.
 *
 * These run without a session on purpose. The login pages branch on
 * `/api/me/tenants`, and the signup handoff branches on the install
 * status, so each branching state is pinned with a route mock rather
 * than left to whichever state the shared fixture happens to answer.
 */

const APP_URL = "https://app.booppr.com";

/** Read one attribute off the first match. */
async function attr(I, selector, name) {
  return I.grabAttributeFrom(selector, name);
}

Feature("Marketing site content");

Scenario("the hero states the promise and points at the funnel", async ({ I }) => {
  I.amOnPage(`${SURFACES.site}/`);
  await seeTextLoose(I, "Line-by-line review");
  await seeTextLoose(I, "on every pull request.");
  // The eyebrow is uppercased by CSS, so read it through getByText
  // (rendered textContent) rather than I.see (visible innerText).
  await seeTextLoose(I, "AI PR Review");
  I.seeElement(".hero-mascot img");

  const href = await attr(I, ".hero-ctas a", "href");
  if (href !== `${APP_URL}/signup`) {
    throw new Error(`hero CTA points at ${href}`);
  }
  I.seeNoConsoleErrors();
});

Scenario("every narrative section renders", async ({ I }) => {
  I.amOnPage(`${SURFACES.site}/`);
  await seeTextLoose(I, "Three steps. No manual.");
  I.see("Install the app");
  I.see("Open a PR");
  I.see("Read the findings");
  await seeTextLoose(I, "What Boop actually leaves behind.");
  await seeTextLoose(I, "What Boop will not do");
  I.see("Merge without you.");
  I.see("Comment on every line.");
  await seeTextLoose(I, "What happens next");
  I.see("Install, and get your workspace ready right away.");
  await seeTextLoose(I, "Get Boop on your next PR.");
  await seeTextLoose(I, "© 2026 Qubitquilt");
});

Scenario("the nav targets the how section and the app entry points", async ({ I }) => {
  I.amOnPage(`${SURFACES.site}/`);

  const expected = new Map([
    ['a[href="#how"]', "#how"],
    ['a[href="#artifact"]', "#artifact"],
    ['a[href="https://app.booppr.com/login"]', `${APP_URL}/login`],
    ['a[href="https://app.booppr.com/signup"]', `${APP_URL}/signup`],
  ]);
  for (const [selector, want] of expected) {
    const href = await attr(I, `.nav-links ${selector}`, "href");
    if (href !== want) throw new Error(`${selector} href is ${href}`);
  }

  await I.usePlaywrightTo("follow the in-page link", async ({ page }) => {
    await page.locator('.nav-links a[href="#how"]').click();
    await page.waitForURL(/#how$/, { timeout: 5000 });
  });
  I.seeElement("#how");
  await seeTextLoose(I, "Three steps. No manual.");
});

Scenario("the footer carries the sign-in path", async ({ I }) => {
  I.amOnPage(`${SURFACES.site}/`);
  I.seeElement(`footer a[href="${APP_URL}/login"]`);
  I.seeElement('footer a[href="https://github.com/qubitquilt/boop"]');
  I.seeNoConsoleErrors();
});

Feature("Signup funnel");

Scenario("/signup is the GitHub install handoff, not a form", async ({ I }) => {
  I.amOnPage(`${SURFACES.tenant}/signup`);
  I.see("Install BoopPr.");
  I.seeElement('a[href="https://github.com/apps/booppr/installations/new"]');
  I.seeElement('a[href="/signup/done"]');
  I.seeElement('a[href="/login"]');
  // No identity form: GitHub is the only identity in this funnel.
  I.dontSeeElement("input[type=email]");
  I.dontSeeElement("input[type=password]");
  I.seeNoConsoleErrors();
});

Scenario("an install that has landed hands off to the tenant OAuth leg", async ({ I }) => {
  I.amOnPage(`${SURFACES.tenant}/signup/done?installation_id=42`);
  await seeTextLoose(I, "BoopPr is ready.");
  I.see("Workspace: Acme Corp");

  const href = await attr(I, 'a[href^="/auth/tenant/"]', "href");
  if (href !== "/auth/tenant/acme/login") {
    throw new Error(`continue link points at ${href}`);
  }
  I.seeNoConsoleErrors();
});

Scenario("an install still waiting shows the poll state", async ({ I }) => {
  // Mock before navigating: the page polls on mount.
  I.mockRoute("**/api/signup/status**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ready: false }),
    }),
  );
  I.amOnPage(`${SURFACES.tenant}/signup/done?installation_id=42`);
  await seeTextLoose(I, "Setting up your Boop");
  await seeTextLoose(I, "This page finishes on its own.");
  I.dontSeeElement('a[href^="/auth/tenant/"]');
});

Scenario("a signed-out visitor without an install gets the sign-in branch", async ({ I }) => {
  I.mockRoute("**/api/me/tenants", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "unauthenticated" }),
    }),
  );
  I.amOnPage(`${SURFACES.tenant}/signup/done`);
  await seeTextLoose(I, "Install recorded. Sign in to see your workspace.");
  I.seeElement('a[href="/login"]');
});

Scenario("a failing status endpoint surfaces the retry alert", async ({ I }) => {
  I.mockRoute("**/api/signup/status**", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "boom" }),
    }),
  );
  I.amOnPage(`${SURFACES.tenant}/signup/done?installation_id=42`);
  await seeTextLoose(I, "status endpoint answered 500");
  I.seeElement('[role="alert"]');
});

Feature("Sign-in entries");

Scenario("the admin entry forwards a safe return path to the receiver", async ({ I }) => {
  I.amOnPage(`${SURFACES.admin}/login?return=%2Fmetrics`);
  I.see("BoopPr admin");
  I.see("GitHub org owners only");
  I.seeElement('a[href="/auth/admin/login?return=%2Fmetrics"]');
  I.seeNoConsoleErrors();
});

Scenario("an unsafe admin return path is dropped", async ({ I }) => {
  // An absolute URL would make the admin app an open redirect; the page
  // forwards only its own gated prefixes.
  I.amOnPage(`${SURFACES.admin}/login?return=${encodeURIComponent("https://evil.example/")}`);
  I.seeElement('a[href="/auth/admin/login"]');
  I.dontSeeElement('a[href*="evil.example"]');
});

Scenario("the tenant entry signs out to the per-tenant OAuth leg", async ({ I }) => {
  I.mockRoute("**/api/me/tenants", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "unauthenticated" }),
    }),
  );
  I.amOnPage(`${SURFACES.tenant}/login?slug=acme&return=%2Ft%2Facme%2Fhome`);
  await seeTextLoose(I, "Sign in with GitHub to open your workspace");
  I.seeElement('a[href="/auth/tenant/acme/login"]');
  await seeTextLoose(I, "Signing in returns you to /t/acme/home");
});

Scenario("a signed-in member sees each tenant as a first-class entry", async ({ I }) => {
  // The shared fixture answers /api/me/tenants with acme.
  I.amOnPage(`${SURFACES.tenant}/login`);
  await seeTextLoose(I, "Your tenants:");
  I.seeElement('a[href="/t/acme/home"]');
  I.seeNoConsoleErrors();
});

Scenario("a signed-in user with no memberships gets the invite explanation", async ({ I }) => {
  I.mockRoute("**/api/me/tenants", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ tenants: [] }),
    }),
  );
  I.amOnPage(`${SURFACES.tenant}/login`);
  await seeTextLoose(I, "not a member of any workspace yet");
  await seeTextLoose(I, "invite you by your GitHub login");
  I.dontSeeElement('a[href^="/t/"]');
});
