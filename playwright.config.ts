import { defineConfig, devices } from "@playwright/test";

import { MOCK_RECEIVER, SURFACES } from "./e2e/lib/surfaces";

/**
 * E2E config for the three web surfaces.
 *
 * The apps run through the normal pnpm dev workspace, so a test
 * failure here is a real rendering failure, not a fixture artifact.
 * Do not swap in a standalone server or a production build — the
 * suite is meant to cover the path people actually run.
 *
 * The receiver is NOT started. Anything needing data gets it from the
 * route mocks in e2e/lib/api-mocks.ts, so the suite has no dependency
 * on Postgres, GitHub OAuth, or a cluster.
 */

const CI = !!process.env.CI;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /.*\.spec\.ts/,
  globalSetup: "./e2e/global-setup.ts",
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  workers: CI ? 2 : undefined,
  reporter: CI ? [["github"], ["html", { open: "never" }]] : [["list"]],
  // Generous: a cold Next dev compile of a route nobody has hit yet
  // takes several seconds, and the suite runs against `pnpm dev`
  // precisely so it covers that path.
  timeout: 45_000,
  expect: { timeout: 10_000 },

  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },

  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],

  webServer: [
    {
      // The receiver stand-in. Both consoles fetch it from the
      // browser (through the /api rewrite) AND from the server
      // during SSR, and page.route() only covers the former — so
      // this has to be a real listener on the port BOOP_RECEIVER_URL
      // points at.
      command: "node e2e/mock-receiver.mjs",
      url: `${MOCK_RECEIVER}/api/me/tenants`,
      reuseExistingServer: !CI,
      timeout: 20_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      // dev:e2e, not dev — it sets the two JWT secrets the middleware
      // verifies against (and BOOP_RECEIVER_URL at the mock above),
      // which is what makes minted sessions valid.
      command: "pnpm dev:e2e",
      url: SURFACES.site,
      reuseExistingServer: !CI,
      timeout: 180_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  ],
});