import { expect, test as base, type Page } from "@playwright/test";
import { SignJWT } from "jose";

import { ADMIN_SECRET, TENANT_SECRET } from "./surfaces";

/**
 * Auth helpers.
 *
 * Both consoles gate on a JWT the receiver normally mints. The
 * middleware verifies the signature with a shared secret from the
 * environment (BOOP_ADMIN_SESSION_JWT_SECRET / BOOP_SESSION_JWT_SECRET)
 * and checks specific claims:
 *
 *   admin  — `platform_admin: true` and a non-empty `sub`
 *   tenant — `tenants[]` must contain the requested slug (that is
 *            the fast path; the live-membership fallback is only
 *            reached when the mint-time snapshot misses)
 *
 * So minting the token here is enough through the gate. No IdP, no
 * receiver, no cluster. The secret has to match what the dev server
 * was started with — see the webServer env in playwright.config.ts.
 */

const enc = (s: string) => new TextEncoder().encode(s);

/** A valid `boop_admin_session` cookie value. */
export async function mintAdminToken(opts: { sub?: string } = {}) {
  return new SignJWT({ platform_admin: true })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(opts.sub ?? "9999")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(enc(ADMIN_SECRET));
}

/** A valid `boop_session` cookie value carrying slug membership. */
export async function mintTenantToken(opts: {
  slug: string;
  role?: string;
  sub?: string;
}) {
  return new SignJWT({
    tenants: [{ id: opts.slug, role: opts.role ?? "admin" }],
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(opts.sub ?? "8888")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(enc(TENANT_SECRET));
}

async function setCookie(
  context: import("@playwright/test").BrowserContext,
  name: string,
  value: string,
) {
  await context.addCookies([
    { name, value, domain: "localhost", path: "/" },
  ]);
}

/**
 * Navigate, retrying once on the dev server's cold-compile abort.
 *
 * The suite runs against `pnpm dev`, so a route nobody has hit yet
 * compiles on first request and Next can drop the in-flight
 * navigation (net::ERR_ABORTED, "frame was detached"). global-setup
 * warms the common routes; this catches the rest. The retry is
 * scoped to that one error — a real navigation failure still throws.
 */
async function navigate(page: Page, url: string) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
  } catch (err) {
    if (!/ERR_ABORTED|frame was detached/.test(String(err))) throw err;
    await page.goto(url, { waitUntil: "domcontentloaded" });
  }
}

export type Fixtures = {
  /** Mint an admin session. Returns the slug-free admin cookie. */
  admin: {
    /** Set the cookie and land on `path` (default the app root). */
    open: (path?: string) => Promise<void>;
  };
  /** Mint a tenant session for `slug`. */
  tenant: {
    /** Set the cookie and land on `path` under `/t/<slug>`. */
    open: (opts?: { slug?: string; path?: string; role?: string }) => Promise<void>;
  };
};

/**
 * Every spec importing `test` from here gets a minted session helper.
 *
 * There is no page.route() mocking here — receiver fixtures live in
 * e2e/mock-receiver.mjs, which answers both the browser's /api
 * rewrites and the RSC layer's direct fetches during SSR. A second
 * mock layer in the browser would shadow that and 404 whatever it
 * happened not to know about.
 */
export const test = base.extend<Fixtures>({
  admin: async ({ context, baseURL, page }, use) => {
    await use({
      open: async (path = "/") => {
        await setCookie(context, "boop_admin_session", await mintAdminToken());
        await navigate(page, `${baseURL}${path}`);
      },
    });
  },

  tenant: async ({ context, baseURL, page }, use) => {
    await use({
      open: async (opts = {}) => {
        const slug = opts.slug ?? "acme";
        await setCookie(
          context,
          "boop_session",
          await mintTenantToken({ slug, role: opts.role }),
        );
        await navigate(page, `${baseURL}/t/${slug}${opts.path ?? "/home"}`);
      },
    });
  },
});

export { expect };