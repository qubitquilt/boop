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

export async function signInTenant(I, slug = "acme") {
  await I.setCookie({
    name: "boop_session",
    value: await mintTenantToken({ slug }),
    domain: "localhost",
    path: "/",
  });
}

/**
 * Navigation budget, shared with the config's `getPageTimeout` so tuning
 * one cannot drift from the other.
 */
export const NAVIGATION_TIMEOUT_MS = 60000;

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
      if (!/Timeout/i.test(String(err?.message ?? err))) throw err;
      const got = new URL(page.url());
      if (got.origin !== want.origin || got.pathname !== want.pathname) {
        throw err;
      }
    }
  });
}

/** Give the client bundle a moment to hydrate after the navigation. */
async function settleHydration(I, surface) {
  await I.usePlaywrightTo(`let the ${surface} page hydrate`, async ({ page }) => {
    await page.waitForTimeout(500);
  });
}

/** Mint an admin session and land on `path` (default the app root). */
export async function openAdmin(I, path = "/") {
  await signInAdmin(I);
  await gotoTolerant(I, `${SURFACES.admin}${path}`);
  await settleHydration(I, "admin");
}

/** Mint a tenant session for `slug` and land under `/t/<slug>`. */
export async function openTenant(I, { slug = "acme", path = "/home" } = {}) {
  await signInTenant(I, slug);
  await gotoTolerant(I, `${SURFACES.tenant}/t/${slug}${path}`);
  await settleHydration(I, "tenant");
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
export async function seeTextLoose(I, text, timeoutMs = 15000) {
  await I.usePlaywrightTo(`see text "${text}"`, async ({ page }) => {
    try {
      await page.getByText(text, { exact: false }).first().waitFor({ timeout: timeoutMs });
    } catch {
      throw new Error(`text not found: ${text}`);
    }
  });
}

/**
 * Wait for an element to be visible, up to 15s. CodeceptJS's
 * `seeElement` uses a one-second check; Next's dev server can still be
 * streaming a cold route at that point even though the screenshot a
 * moment later shows the page. Use this for SSR elements asserted right
 * after a navigation.
 */
export async function seeElementLoose(I, selector, timeoutMs = 15000) {
  await I.usePlaywrightTo(`see element ${selector}`, async ({ page }) => {
    try {
      await page.locator(selector).first().waitFor({ state: "visible", timeout: timeoutMs });
    } catch {
      throw new Error(`element not visible: ${selector}`);
    }
  });
}

/**
 * Assert a KPI card's value by scoping to the card that owns the label.
 * A bare `I.see("7")` is satisfied by any digit on the page (a PR
 * number, a budget caption), so it cannot prove the card rendered the
 * right number. The card's `<strong>` is the value node.
 */
export async function seeKpi(I, label, value, timeout = {}) {
  const { timeoutMs = 15000 } =
    typeof timeout === "number" ? { timeoutMs: timeout } : timeout;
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
