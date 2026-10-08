/**
 * Shared E2E constants.
 *
 * Kept out of playwright.config.ts on purpose: a spec that imports the
 * config executes defineConfig a second time. Both the config and the
 * specs read these instead.
 */

const PORT_ADMIN = 3001;
const PORT_TENANT = 3002;
const PORT_SITE = 3003;
const PORT_RECEIVER = 8080;

export const SURFACES = {
  site: `http://localhost:${PORT_SITE}`,
  admin: `http://localhost:${PORT_ADMIN}`,
  tenant: `http://localhost:${PORT_TENANT}`,
} as const;

/**
 * Where e2e/mock-receiver.mjs listens. `dev:e2e` points
 * BOOP_RECEIVER_URL here; the browser reaches it through the apps'
 * same-origin /api rewrite.
 */
export const MOCK_RECEIVER = `http://127.0.0.1:${PORT_RECEIVER}`;

/**
 * Session JWT secrets the apps' middleware verify against.
 *
 * These MUST match the `dev:e2e` script in package.json — that script
 * is what starts the dev server Playwright boots. Change one, change
 * the other, or every authenticated test bounces to /login.
 */
export const ADMIN_SECRET = "e2e-admin-session-secret-do-not-use-in-prod";
export const TENANT_SECRET = "e2e-tenant-session-secret-do-not-use-in-prod";

/** Breakpoint values from the responsive layer in tokens.css. */
export const RAIL_WIDTH = 60;
export const SIDEBAR_WIDTH = 234;
export const TYPE_FLOOR_PX = 11;