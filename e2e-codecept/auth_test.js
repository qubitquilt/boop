import { SignJWT } from "jose";

import {
  ADMIN_SECRET,
  TENANT_SECRET,
  NAVIGATION_TIMEOUT_MS,
  SURFACES,
  dontSeeTextLoose,
  seeElementVisible,
  seeTextLoose,
} from "./support.js";

/**
 * The session gates, exercised with crafted tokens rather than only the
 * happy-path mints.
 *
 * Three properties matter and none of them are visible from a valid
 * cookie: the signature, the claim the middleware requires, and the
 * tenant scope. A token that verifies but lacks the claim is not an
 * admin; a valid tenant token for one workspace is not a key to
 * another; and a receiver outage during the live membership check is a
 * 503, never a quiet login redirect.
 */

const enc = (s) => new TextEncoder().encode(s);

async function mintToken(secret, claims, { sub = "9999", expired = false } = {}) {
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setIssuedAt();
  jwt.setExpirationTime(
    expired ? Math.floor(Date.now() / 1000) - 3600 : "1h",
  );
  return jwt.sign(enc(secret));
}

async function setSession(I, name, token) {
  await I.clearCookie();
  await I.setCookie({ name, value: token, domain: "localhost", path: "/" });
}

function currentURL(I) {
  return I.grabCurrentUrl().then((url) => new URL(url));
}

/**
 * Land on /t/acme/home with the mock's tenant-summary read forced to
 * `status`. The claim carries acme, so the middleware's fast path
 * passes and the switch reaches the layout's own read, not the gate.
 */
async function enterTenantWithSummaryStatus(I, status) {
  const acme = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "acme", role: "admin" }],
  });
  await I.setCookie({
    name: "boop_test_tenant",
    value: String(status),
    domain: "localhost",
    path: "/",
  });
  await I.setCookie({
    name: "boop_session",
    value: acme,
    domain: "localhost",
    path: "/",
  });
  I.amOnPage(`${SURFACES.tenant}/t/acme/home`);
}

function assertLoginRedirect(current, { returnTo, slug } = {}) {
  if (current.pathname !== "/login") {
    throw new Error(`expected /login, landed on ${current.pathname}`);
  }
  if (returnTo !== undefined && current.searchParams.get("return") !== returnTo) {
    throw new Error(
      `return param is ${current.searchParams.get("return")}, want ${returnTo}`,
    );
  }
  if (slug !== undefined && current.searchParams.get("slug") !== slug) {
    throw new Error(`slug param is ${current.searchParams.get("slug")}, want ${slug}`);
  }
}

Feature("Admin session claims");

Scenario("a token must be signed with the admin secret and carry the claim", async ({ I }) => {
  const cases = [
    {
      label: "no platform_admin claim",
      token: await mintToken(ADMIN_SECRET, { tenants: [{ id: "acme", role: "admin" }] }),
    },
    {
      label: "expired",
      token: await mintToken(ADMIN_SECRET, { platform_admin: true }, { expired: true }),
    },
    {
      label: "wrong secret",
      token: await mintToken(TENANT_SECRET, { platform_admin: true }),
    },
  ];

  for (const c of cases) {
    await setSession(I, "boop_admin_session", c.token);
    I.amOnPage(`${SURFACES.admin}/tenants`);
    const current = await currentURL(I);
    try {
      assertLoginRedirect(current, { returnTo: "/tenants" });
    } catch (err) {
      throw new Error(`${c.label}: ${err.message}`);
    }
  }
});

Scenario("a tenant session is not an admin session", async ({ I }) => {
  const tenant = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "acme", role: "admin" }],
  });
  await setSession(I, "boop_session", tenant);
  I.amOnPage(`${SURFACES.admin}/tenants`);

  const current = await currentURL(I);
  assertLoginRedirect(current, { returnTo: "/tenants" });
});

Feature("Tenant session scope");

Scenario("a session for one tenant cannot open another", async ({ I }) => {
  const acme = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "acme", role: "admin" }],
  });
  await setSession(I, "boop_session", acme);
  I.amOnPage(`${SURFACES.tenant}/t/other/home`);

  // The claim misses "other", so the middleware consults the live
  // membership list; it answers acme only.
  const current = await currentURL(I);
  assertLoginRedirect(current, {
    returnTo: "/t/other/home",
    slug: "other",
  });
});

Scenario("an expired tenant session is refused", async ({ I }) => {
  const expired = await mintToken(
    TENANT_SECRET,
    { tenants: [{ id: "acme", role: "admin" }] },
    { expired: true },
  );
  // setSession clears the jar, so set the receiver switch after it.
  await setSession(I, "boop_session", expired);
  await I.setCookie({
    name: "boop_test_receiver",
    value: "unauthorized",
    domain: "localhost",
    path: "/",
  });
  I.amOnPage(`${SURFACES.tenant}/t/acme/home`);

  // The claim fails verification, so the middleware asks the receiver:
  // a 401 there is an auth answer, not a membership miss.
  const current = await currentURL(I);
  assertLoginRedirect(current, { returnTo: "/t/acme/home", slug: "acme" });
});

Scenario("an admin session alone cannot open the tenant console", async ({ I }) => {
  const admin = await mintToken(ADMIN_SECRET, { platform_admin: true });
  await setSession(I, "boop_admin_session", admin);
  I.amOnPage(`${SURFACES.tenant}/t/acme/home`);

  const current = await currentURL(I);
  assertLoginRedirect(current, { returnTo: "/t/acme/home", slug: "acme" });
});

Scenario("a member role reaches the console but not settings", async ({ I }) => {
  // The role comes from the live membership answer, not the mint-time
  // claim — the mock switch models a member-granted session.
  I.setCookie({ name: "boop_test_role", value: "member", domain: "localhost", path: "/" });
  const member = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "acme", role: "member" }],
  });
  await I.setCookie({
    name: "boop_session",
    value: member,
    domain: "localhost",
    path: "/",
  });

  I.amOnPage(`${SURFACES.tenant}/t/acme/home`);
  await seeTextLoose(I, "Acme Corp");
  await seeTextLoose(I, "Member");

  I.amOnPage(`${SURFACES.tenant}/t/acme/settings`);
  await seeTextLoose(I, "Workspace settings require an admin");
  I.dontSeeElement('nav[aria-label="Workspace settings sections"]');
});

Scenario("a receiver outage during the live check fails closed with 503", async ({ I }) => {
  const acme = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "acme", role: "admin" }],
  });
  await I.setCookie({ name: "boop_test_receiver", value: "down", domain: "localhost", path: "/" });
  await I.setCookie({
    name: "boop_session",
    value: acme,
    domain: "localhost",
    path: "/",
  });

  // The claim misses "other" and the live lookup answers 500; the
  // middleware must not fold that into an authenticated member's login
  // redirect.
  await I.usePlaywrightTo("the gate answers 503", async ({ page }) => {
    const res = await page.goto(`${SURFACES.tenant}/t/other/home`, {
      waitUntil: "domcontentloaded",
      timeout: NAVIGATION_TIMEOUT_MS,
    });
    if (res?.status() !== 503) {
      throw new Error(`expected 503, got ${res?.status()}`);
    }
  });
  await seeTextLoose(I, "session check unavailable");
});

Feature("Tenant shell failure handling");

Scenario("a receiver 5xx on the live membership read renders the error boundary", async ({ I }) => {
  // BOOP-474: the shell's own /api/me/tenants read fails with 500. The
  // claim carries acme, so the middleware's fast path passes and the
  // outage lands in the layout, which must hand an authenticated member
  // to the app error boundary — never to notFound().
  const acme = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "acme", role: "admin" }],
  });
  await I.setCookie({
    name: "boop_test_receiver",
    value: "down",
    domain: "localhost",
    path: "/",
  });
  await I.setCookie({
    name: "boop_session",
    value: acme,
    domain: "localhost",
    path: "/",
  });

  I.amOnPage(`${SURFACES.tenant}/t/acme/home`);

  await seeTextLoose(I, "Something went sideways loading this page");
  await seeTextLoose(I, "Try again");
  await dontSeeTextLoose(I, "This page could not be found");
});

Scenario("an unknown tenant still renders not-found", async ({ I }) => {
  // The 404 branch the fix must preserve: a slug the receiver does not
  // know is a not-found answer, not a receiver fault.
  const missing = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "missing", role: "admin" }],
  });
  await I.setCookie({
    name: "boop_session",
    value: missing,
    domain: "localhost",
    path: "/",
  });

  I.amOnPage(`${SURFACES.tenant}/t/missing/home`);

  await seeTextLoose(I, "This page could not be found");
  await dontSeeTextLoose(I, "Something went sideways loading this page");
});

Scenario("a 5xx on the tenant summary renders the error boundary", async ({ I }) => {
  // The headline BOOP-474 path: the summary read itself is the failure,
  // and no membership read can mask it. This is the scenario that would
  // catch a split where only the membership read keeps rethrowing.
  await enterTenantWithSummaryStatus(I, 500);

  await seeTextLoose(I, "Something went sideways loading this page");
  await seeTextLoose(I, "Try again");
  await dontSeeTextLoose(I, "This page could not be found");
});

Scenario("the error boundary's Try again requests a fresh render and recovers", async ({ I }) => {
  // Next's `retry` refreshes the route before clearing the boundary, so
  // the click must ask the app for a fresh RSC payload. A `reset`-only
  // action clears the boundary around the same failed payload, throws
  // again, and never issues this request.
  await enterTenantWithSummaryStatus(I, 500);
  await seeTextLoose(I, "Something went sideways loading this page");

  await I.setCookie({
    name: "boop_test_tenant",
    value: "recovered",
    domain: "localhost",
    path: "/",
  });

  await I.usePlaywrightTo("Try again requests a fresh RSC payload", async ({ page }) => {
    const refresh = page.waitForRequest(
      (req) => req.url().includes("/t/acme/home") && req.url().includes("_rsc="),
      { timeout: 15000 },
    );
    await page.getByRole("button", { name: "Try again" }).click();
    await refresh;
  });

  await seeTextLoose(I, "Open pull requests");
  await dontSeeTextLoose(I, "Something went sideways loading this page");
});

Scenario("an admin membership list shows the Settings nav item", async ({ I }) => {
  // Positive control for the stale-list scenario below. Its absence
  // check proves nothing if the selector never matches the Settings
  // item, so render the same page with the live list saying admin and
  // assert the same selector and the same switcher role line.
  const acme = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "acme", role: "admin" }],
  });
  await I.setCookie({
    name: "boop_session",
    value: acme,
    domain: "localhost",
    path: "/",
  });

  I.amOnPage(`${SURFACES.tenant}/t/acme/home`);

  await seeElementVisible(I, 'a[href="/t/acme/settings"]');
  await I.usePlaywrightTo("the workspace switcher shows the admin role", async ({ page }) => {
    await page
      .getByTestId("boop-workspace-switcher")
      .getByText("admin", { exact: true })
      .waitFor({ timeout: 15000 });
  });
});

Scenario("a stale membership list keeps the shell at the member role", async ({ I }) => {
  // BOOP-474 review: a 200 list without the slug (a 60s cache row that
  // predates the grant) still renders the shell, but the role is the
  // lowest one: the switcher's role line says "member", and the Settings
  // nav item, which only admins get, is absent. The value is not an
  // authorization answer — the settings layout re-reads the live role.
  const adminClaim = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "acme", role: "admin" }],
  });
  await I.setCookie({
    name: "boop_test_list",
    value: "empty-without-slug",
    domain: "localhost",
    path: "/",
  });
  await I.setCookie({
    name: "boop_session",
    value: adminClaim,
    domain: "localhost",
    path: "/",
  });

  I.amOnPage(`${SURFACES.tenant}/t/acme/home`);

  await seeTextLoose(I, "Open pull requests");
  await I.usePlaywrightTo("the workspace switcher shows the member role", async ({ page }) => {
    // "Member" on its own is not a role assertion: the home page has an
    // "Active members" KPI that every role sees. Scope to the switcher's
    // role line (lowercase, the currentRole prop) instead.
    await page
      .getByTestId("boop-workspace-switcher")
      .getByText("member", { exact: true })
      .waitFor({ timeout: 15000 });
  });
  I.dontSeeElement('a[href="/t/acme/settings"]');
});

Scenario("a malformed membership 200 renders the error boundary", async ({ I }) => {
  // A 200 without the `tenants` key is a malformed receiver answer, not
  // an empty list. It must reach the error boundary rather than render a
  // member-shaped shell.
  const acme = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "acme", role: "admin" }],
  });
  await I.setCookie({
    name: "boop_test_list",
    value: "missing-key",
    domain: "localhost",
    path: "/",
  });
  await I.setCookie({
    name: "boop_session",
    value: acme,
    domain: "localhost",
    path: "/",
  });

  I.amOnPage(`${SURFACES.tenant}/t/acme/home`);

  await seeTextLoose(I, "Something went sideways loading this page");
  await dontSeeTextLoose(I, "This page could not be found");
});

Scenario("a 403 on the tenant summary stays not-found", async ({ I }) => {
  // 403 is "not a member of this tenant": the other half of the
  // notFound() arm, kept from before BOOP-474.
  await enterTenantWithSummaryStatus(I, 403);

  await seeTextLoose(I, "This page could not be found");
  await dontSeeTextLoose(I, "Something went sideways loading this page");
});

Scenario("a 401 on the tenant summary stays not-found", async ({ I }) => {
  // A 401 on the summary read keeps the notFound() contract, as before
  // BOOP-474. This scenario uses a valid claim, so it never reaches the
  // middleware's expired-session redirect and is not coverage of it:
  // that redirect is pinned by "an expired tenant session is refused".
  // What this pins is the layout's answer when a 401 still reaches the
  // render — an auth answer, never the receiver-fault error screen.
  await enterTenantWithSummaryStatus(I, 401);

  await seeTextLoose(I, "This page could not be found");
  await dontSeeTextLoose(I, "Something went sideways loading this page");
});

Scenario("a 401 on the live membership read stays not-found", async ({ I }) => {
  // The existing outage switch answers /api/me/tenants with 401 while the
  // summary read stays 200, so this is the one path where the membership
  // list alone decides the screen. It follows the same rule as the
  // summary: auth answers surface as notFound(), never as a "member"
  // shell and never as the receiver-fault error boundary.
  const acme = await mintToken(TENANT_SECRET, {
    tenants: [{ id: "acme", role: "admin" }],
  });
  await I.setCookie({
    name: "boop_test_receiver",
    value: "unauthorized",
    domain: "localhost",
    path: "/",
  });
  await I.setCookie({
    name: "boop_session",
    value: acme,
    domain: "localhost",
    path: "/",
  });

  I.amOnPage(`${SURFACES.tenant}/t/acme/home`);

  await seeTextLoose(I, "This page could not be found");
  await dontSeeTextLoose(I, "Something went sideways loading this page");
});
