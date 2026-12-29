import { SignJWT } from "jose";

/**
 * Shared e2e constants and helpers — the CodeceptJS form of
 * e2e/lib/surfaces.ts and e2e/lib/auth.ts.
 */

const PORT_ADMIN = 3001;
const PORT_TENANT = 3002;
const PORT_SITE = 3003;
const PORT_RECEIVER = 8080;

export const SURFACES = {
  site: `http://localhost:${PORT_SITE}`,
  admin: `http://localhost:${PORT_ADMIN}`,
  tenant: `http://localhost:${PORT_TENANT}`,
};

/** Where e2e/mock-receiver.mjs listens; dev:e2e points BOOP_RECEIVER_URL here. */
export const MOCK_RECEIVER = `http://127.0.0.1:${PORT_RECEIVER}`;

/**
 * The acme run-slice paths the mock receiver recorded since the last
 * reset: the tenant's runs list plus run-99's slices, which is what this
 * suite's tab-isolation spec watches. The name carries the scope so a
 * second caller does not find it only in this comment. A failed read
 * names the caller's label and the status instead of surfacing a
 * destructuring error (BOOP-479 review #868).
 */
export async function acmeRunSlicePaths(label = "request log") {
  const res = await fetch(`${MOCK_RECEIVER}/mock/requests`);
  if (!res.ok) {
    throw new Error(`${label}: the mock request log answered ${res.status}`);
  }
  const body = await res.json();
  const requests = body?.requests;
  if (!Array.isArray(requests)) {
    throw new Error(`${label}: the mock request log returned no requests array`);
  }
  const run99 = "/api/tenants/acme/runs/run-99";
  return [...new Set(requests.map((r) => r.path))].filter(
    (path) =>
      path === "/api/tenants/acme/runs" ||
      path === run99 ||
      path.startsWith(`${run99}/`),
  );
}

/**
 * Session JWT secrets the apps' middleware verify against. These MUST
 * match the `dev:e2e` script in package.json — change one, change both.
 */
export const ADMIN_SECRET = "e2e-admin-session-secret-do-not-use-in-prod";
export const TENANT_SECRET = "e2e-tenant-session-secret-do-not-use-in-prod";

/** Breakpoint values from the responsive layer in tokens.css. */
export const RAIL_WIDTH = 60;
export const SIDEBAR_WIDTH = 234;
export const TYPE_FLOOR_PX = 11;

export const VIEWPORTS = {
  phone: { width: 390, height: 844 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1440, height: 900 },
};

const enc = (s) => new TextEncoder().encode(s);

export async function mintAdminToken(sub = "9999") {
  return new SignJWT({ platform_admin: true })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(enc(ADMIN_SECRET));
}

export async function mintTenantToken({ slug, role = "admin", sub = "8888" }) {
  return new SignJWT({ tenants: [{ id: slug, role }] })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(enc(TENANT_SECRET));
}

export async function signInAdmin(I) {
  await I.setCookie({
    name: "boop_admin_session",
    value: await mintAdminToken(),
    domain: "localhost",
    path: "/",
  });
}

/**
 * Mint the tenant session cookie on a CodeceptJS `I` or a Playwright helper.
 * Both expose the same `setCookie` shape, so scenarios and helpers share one
 * definition of the session contract instead of duplicating the cookie mint.
 */
export async function signInTenantOn(actor, slug = "acme") {
  await actor.setCookie({
    name: "boop_session",
    value: await mintTenantToken({ slug }),
    domain: "localhost",
    path: "/",
  });
}

export async function signInTenant(I, slug = "acme") {
  await signInTenantOn(I, slug);
}

/**
 * Navigation budget, shared with the config's `getPageTimeout` so tuning
 * one cannot drift from the other.
 */
export const NAVIGATION_TIMEOUT_MS = 60000;

/** True when a Playwright rejection is its timeout, not a selector or closed-page error. */
function isTimeout(err) {
  return /Timeout/i.test(String(err?.message ?? err));
}

/** Normalize a millisecond budget passed as a number or an options bag. */
function timeoutBudget(value, fallback = 15000) {
  if (typeof value === "number") return value;
  return value?.timeoutMs ?? value?.timeout ?? fallback;
}

/**
 * Navigate, tolerating a committed navigation whose `domcontentloaded`
 * stalls under CI load.
 *
 * The admin root rendered correctly (screenshot: the 60px rail was
 * already there) while `page.goto(..., 'domcontentloaded')` ran out its
 * budget. Re-navigating would fix nothing and would wedge the sticky
 * live-tail fixture, so: if the URL committed to the intended origin and
 * exact path, continue and let the caller's locator assertions prove
 * readiness. A navigation that never committed still throws. The exact
 * path matters: with `startsWith`, the root "/" would accept a redirect
 * to /login and turn a fast failure into a long wait.
 */
export async function gotoTolerant(I, url) {
  const want = new URL(url);
  await I.usePlaywrightTo(`navigate to ${url}`, async ({ page }) => {
    try {
      await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: NAVIGATION_TIMEOUT_MS,
      });
    } catch (err) {
      if (!isTimeout(err)) throw err;
      const got = new URL(page.url());
      if (got.origin !== want.origin || got.pathname !== want.pathname) {
        throw err;
      }
    }
  });
}

/**
 * Wait for the app's hydration marker. The root layouts render
 * HydrationSignal, which sets `data-boop-hydrated` after React attaches.
 * Unlike a fixed sleep, a slow cold start fails at the budget instead of
 * being mistaken for a settled page.
 */
export async function awaitHydration(I, surface, timeoutMs = 15000) {
  if (timeoutMs <= 0) return;
  await I.usePlaywrightTo(`wait for ${surface} hydration`, async ({ page }) => {
    try {
      await page.waitForFunction(
        () => document.documentElement.dataset.boopHydrated === "true",
        undefined,
        { timeout: timeoutMs },
      );
    } catch (err) {
      if (!isTimeout(err)) throw err;
      throw new Error(`${surface} page did not hydrate within ${timeoutMs}ms`);
    }
  });
}

/** Mint an admin session and land on `path` (default the app root). */
export async function openAdmin(I, path = "/", { hydrateTimeoutMs = 15000 } = {}) {
  await signInAdmin(I);
  await gotoTolerant(I, `${SURFACES.admin}${path}`);
  await awaitHydration(I, "admin", hydrateTimeoutMs);
}

/** Mint a tenant session for `slug` and land under `/t/<slug>`. */
export async function openTenant(
  I,
  { slug = "acme", path = "/home", hydrateTimeoutMs = 15000 } = {},
) {
  await signInTenant(I, slug);
  await gotoTolerant(I, `${SURFACES.tenant}/t/${slug}${path}`);
  await awaitHydration(I, "tenant", hydrateTimeoutMs);
}

/** Assert the current URL pathname matches a regex. */
export async function seeUrl(I, pattern) {
  const current = await I.grabCurrentUrl();
  const { pathname, search } = new URL(current);
  const re = pattern instanceof RegExp ? pattern : new RegExp(pattern);
  if (!re.test(pathname)) throw new Error(`expected URL ${re}, got ${pathname}${search}`);
  return pathname;
}

/**
 * Click a client-side link until the URL matches — the CodeceptJS form
 * of the Playwright suite's `expect(async () => {...}).toPass()`. The
 * dev server can drop a router.push while it compiles the target route,
 * so a single click is not enough; this re-clicks until it lands.
 */
export async function clickUntilUrl(I, selector, pattern, { timeoutMs = 30000 } = {}) {
  const re = pattern instanceof RegExp ? pattern : new RegExp(pattern);
  await I.usePlaywrightTo(`click ${selector} until ${re}`, async ({ page }) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (re.test(page.url())) return;
      try {
        await page.locator(selector).first().click({ timeout: 5000 });
      } catch {
        // hydration or compile race; retry
      }
      try {
        await page.waitForURL(re, { timeout: 2000 });
      } catch {
        // not yet; loop
      }
      if (Date.now() > deadline) {
        throw new Error(`did not reach ${re} (still at ${page.url()})`);
      }
    }
  });
}

/**
 * Click a tab until it reports `aria-selected="true"`. The shared Tabs
 * component renders the button in SSR; its handler mounts with
 * hydration, so the first click can be a no-op. Mirrors the main
 * suite's `openTab`.
 */
export async function clickUntilSelected(I, selector, { timeoutMs = 15000 } = {}) {
  await I.usePlaywrightTo(`activate ${selector}`, async ({ page }) => {
    const tab = page.locator(selector).first();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await tab.click({ timeout: 3000 });
      } catch {
        // hydration or compile race; retry
      }
      if ((await tab.getAttribute("aria-selected")) === "true") return;
      if (Date.now() > deadline) {
        throw new Error(`${selector} did not become selected`);
      }
      await page.waitForTimeout(150);
    }
  });
}

/**
 * Click a control (usually a client-rendered tab) until its content is
 * on screen. The button is in the SSR markup before hydration, so a
 * click after `domcontentloaded` can be dropped silently. Re-click until
 * the text the control owns appears.
 */
export async function clickUntilText(I, selector, text, { timeoutMs = 15000 } = {}) {
  await I.usePlaywrightTo(`click ${selector} until "${text}"`, async ({ page }) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await page.locator(selector).first().click({ timeout: 5000 });
      } catch {
        // hydration or compile race; retry
      }
      try {
        await page.getByText(text, { exact: false }).first().waitFor({ timeout: 1500 });
        return;
      } catch {
        // content not mounted yet; loop
      }
      if (Date.now() > deadline) {
        throw new Error(`"${text}" did not appear after clicking ${selector}`);
      }
    }
  });
}

/**
 * Type text one character at a time — the CodeceptJS form of Playwright's
 * `pressSequentially`. `fillField` sets the value in one event and would
 * pass against an editor that re-parses on every keystroke; this
 * reproduces the intermediate prefixes the lens spec exists to pin.
 */
export async function typeSequentially(I, selector, text) {
  await I.usePlaywrightTo(`type "${text}" into ${selector}`, async ({ page }) => {
    const loc = page.locator(selector).first();
    await loc.fill("");
    await loc.pressSequentially(text);
  });
}

/**
 * Assert text is present, case-insensitively — the CodeceptJS form of
 * Playwright's `getByText`. `I.see` is case-sensitive and reads the
 * rendered (CSS-transformed) text, so a heading uppercased by CSS or a
 * lowercased substring in a sentence needs this.
 */
export async function seeTextLoose(I, text, timeout = 15000) {
  const timeoutMs = timeoutBudget(timeout);
  await I.usePlaywrightTo(`see text "${text}"`, async ({ page }) => {
    try {
      // The console renders one responsive variant per breakpoint (a
      // table and a card list) and hides the other with display:none.
      // "See" means the reader can see it, not that the markup exists.
      await page
        .getByText(text, { exact: false })
        .filter({ visible: true })
        .first()
        .waitFor({ timeout: timeoutMs });
    } catch (err) {
      if (!isTimeout(err)) throw err;
      throw new Error(`text not found within ${timeoutMs}ms: ${text}`);
    }
  });
}

/**
 * Wait for an element to become visible, up to 15s. CodeceptJS's
 * `seeElement` uses a one-second check; Next's dev server can still be
 * streaming a cold route at that point even though the screenshot a
 * moment later shows the page.
 *
 * `options.within` narrows the search to a locator; `timeoutMs` is a
 * number or an options bag (the positional number is accepted too).
 * `I.seeElement` stays correct for an element already proven on screen
 * by a preceding wait, or one that only exists after a client action.
 */
export async function seeElementVisible(I, selector, options = {}) {
  const timeoutMs = timeoutBudget(options);
  const { within = null } = options;
  await I.usePlaywrightTo(`wait for element ${selector} to be visible (${timeoutMs}ms)`, async ({ page }) => {
    const root = within ? page.locator(within).first() : page;
    try {
      // Skip the hidden responsive twin when both variants match.
      await root
        .locator(selector)
        .filter({ visible: true })
        .first()
        .waitFor({ state: "visible", timeout: timeoutMs });
    } catch (err) {
      if (!isTimeout(err)) throw err;
      throw new Error(`element not visible or absent within ${timeoutMs}ms: ${selector}`);
    }
  });
}

/**
 * Assert text is absent from a scope for a settle window. A one-shot
 * `dontSee` can pass before a late client render; this polls the scope
 * until the budget expires. The scope must exist; a selector that
 * matches nothing fails instead of passing vacuously.
 */
export async function dontSeeTextLoose(
  I,
  text,
  { within = "body", timeoutMs = 1000 } = {},
) {
  await I.usePlaywrightTo(`do not see "${text}" within ${within}`, async ({ page }) => {
    const scope = page.locator(within).first();
    try {
      await scope.waitFor({ state: "visible", timeout: timeoutMs });
    } catch (err) {
      if (!isTimeout(err)) throw err;
      throw new Error(`absence scope not found within ${timeoutMs}ms: ${within}`);
    }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if ((await scope.getByText(text, { exact: false }).count()) > 0) {
        throw new Error(`unexpected text "${text}" within ${within}`);
      }
      if (Date.now() >= deadline) return;
      await page.waitForTimeout(100);
    }
  });
}

/**
 * Assert a KPI card's value by scoping to the card that owns the label.
 * A bare `I.see("7")` is satisfied by any digit on the page (a PR
 * number, a budget caption), so it cannot prove the card rendered the
 * right number. The card's `<strong>` is the value node.
 */
export async function seeKpi(I, label, value, options = {}) {
  const timeoutMs = timeoutBudget(options);
  await I.usePlaywrightTo(`KPI "${label}" is "${value}"`, async ({ page }) => {
    const card = page.getByTestId("kpi-card").filter({ hasText: label });
    const want = String(value);
    const deadline = Date.now() + timeoutMs;
    let last = "no matching card";
    for (;;) {
      const count = await card.count();
      if (count === 1) {
        last = (await card.getByTestId("kpi-value").innerText()).trim();
        if (last === want) return;
      } else {
        last = `${count} matching cards`;
      }
      if (Date.now() > deadline) {
        throw new Error(`KPI "${label}" did not reach "${want}" (${last})`);
      }
      await page.waitForTimeout(150);
    }
  });
}

/**
 * Assert that an element's colour is the colour a token resolves to.
 *
 * The alternative is a hex in the test, and a hex in the test is a
 * hex that goes stale the moment the palette moves. The rebrand
 * proved it: the active-nav colour went from #efeff1 to #F3F0FF and
 * two suites failed on a value that was correct the day before.
 *
 * The token is resolved by the browser — the probe element carries the
 * token's value, and the comparison is against the same computed
 * colour format the element reports — so the two sides are always
 * comparable whatever the token holds.
 */
export async function expectTokenColor(I, selector, token, options = {}) {
  const timeoutMs = timeoutBudget(options);
  await I.usePlaywrightTo(`${selector} is ${token}`, async ({ page }) => {
    const deadline = Date.now() + timeoutMs;
    let last = "the element is not on the page";
    for (;;) {
      const result = await page
        .locator(selector)
        .first()
        .evaluate(
          (el, tokenName) => {
            const raw = getComputedStyle(document.documentElement)
              .getPropertyValue(tokenName)
              .trim();
            if (!raw) return { actual: null, expected: null, token: tokenName };
            const probe = document.createElement("div");
            probe.style.color = raw;
            document.body.appendChild(probe);
            const expected = getComputedStyle(probe).color;
            probe.remove();
            return { actual: getComputedStyle(el).color, expected, token: tokenName };
          },
          token,
        )
        .catch(() => null);

      if (result && result.actual && result.expected) {
        last = `${result.actual} (expected ${result.expected})`;
        if (result.actual === result.expected) return;
      }
      if (Date.now() > deadline) {
        throw new Error(`${selector} is not ${token}: ${last}`);
      }
      await page.waitForTimeout(150);
    }
  });
}
