import path from "node:path";
import { fileURLToPath } from "node:url";

import { createOpenRouter } from "@openrouter/ai-sdk-provider";

import {
  mintAdminToken,
  mintTenantToken,
  NAVIGATION_TIMEOUT_MS,
  SURFACES,
  unauthenticatedWarmUpLanding,
} from "./support.js";

/**
 * CodeceptJS config — the single runner for the three web surfaces.
 *
 * Playwright is the engine; the Decision helper adds Jev-based intent
 * assertions. `webServer[]` starts the mock receiver AND the dev
 * workspace (the array the Playwright config used), and a `bootstrap`
 * warms the routes so a cold Next compile cannot abort a navigation.
 *
 * Decision mode: `report` when OPENROUTER_API_KEY is present, `skip`
 * otherwise, so the suite runs with no key and can flip to assert once
 * thresholds are tuned. Override with E2E_DECISION_MODE.
 */

const configDir = path.dirname(fileURLToPath(import.meta.url));

const openrouter = createOpenRouter({ apiKey: process.env.OPENROUTER_API_KEY });

const decisionMode =
  process.env.E2E_DECISION_MODE ??
  (process.env.OPENROUTER_API_KEY ? "report" : "skip");

export const config = {
  tests: "./*_test.js",
  output: path.join(configDir, "output"),
  // CodeceptJS timeouts are in seconds.
  timeout: 180,

  // Warm the dev server before any spec runs, the way e2e/global-setup.ts
  // did: the first request for a route compiles on demand and the
  // navigation is otherwise aborted or times out mid-flight.
  //
  // Every fetch is bounded. This hook runs before the first test, so
  // CodeceptJS's per-test timeout does not cover it; an unbounded fetch
  // against a dev server that accepts the connection but stalls on a
  // compile hangs the whole run (observed as a 25-minute job timeout in
  // CI). A timed-out warm-up is recorded; the hook throws after the loop
  // so the miss is loud instead of silent.
  async bootstrap() {
    const admin = await mintAdminToken();
    const tenant = await mintTenantToken({ slug: "acme" });
    // Authenticated routes too: the admin root and the lens screen are
    // async server components that await receiver fetches during SSR, so
    // their first request is the expensive one. Warming them with a
    // minted cookie compiles and populates them before any test.
    const targets = [
      [`${SURFACES.site}/`, null],
      [`${SURFACES.admin}/login`, null],
      [`${SURFACES.tenant}/login`, null],
      [`${SURFACES.admin}/`, `boop_admin_session=${admin}`],
      [`${SURFACES.tenant}/t/acme/home`, `boop_session=${tenant}`],
      [`${SURFACES.tenant}/t/acme/settings/skills`, `boop_session=${tenant}`],
    ];
    const misses = [];
    for (const [url, cookie] of targets) {
      let res;
      try {
        res = await fetch(url, {
          ...(cookie ? { headers: { cookie } } : {}),
          signal: AbortSignal.timeout(20000),
        });
      } catch (err) {
        // A transport miss must not skip the authenticated-landing
        // verdict silently: a port drift or a cold compile would look
        // green. Record it and fail once after every target had a turn.
        misses.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      try {
        // An authenticated warm-up must actually authenticate. A cookie
        // name or claims drift in the middleware would otherwise leave
        // these as silent misses while the suite stays green.
        if (cookie) {
          const landed = unauthenticatedWarmUpLanding(res.status, res.url);
          if (landed !== null) {
            throw new Error(
              `warm-up ${url} was not authenticated (status ${res.status}, landed ${landed}); check the session secret and claims`,
            );
          }
        }
      } finally {
        // Consume/cancel the body: an unread body leaves the socket open.
        await res.body?.cancel().catch(() => {});
      }
    }
    if (misses.length) {
      throw new Error(
        `warm-up missed ${misses.length} target(s):\n${misses.join("\n")}`,
      );
    }
  },

  helpers: {
    Playwright: {
      url: "http://localhost:3003",
      browser: "chromium",
      show: false,
      waitForNavigation: "domcontentloaded",
      // getPageTimeout is navigation; timeout is every other action.
      // Shared with gotoTolerant so the two cannot drift.
      getPageTimeout: NAVIGATION_TIMEOUT_MS,
      timeout: 10000,
      windowSize: "1440x900",
      // Off deliberately. CodeceptJS 4.2.1 starts tracing on the first
      // context only, then calls tracing.stop() on every later per-test
      // context; Playwright 1.63 answers that with a late "handle was
      // not bound in the connection" message and fails the test in its
      // after hook. Failure screenshots (the plugin below) still land in
      // output/; a trace needs `trace: true` plus a CodeceptJS upgrade.
      trace: false,
      video: false,
      // Close each test's browser context instead of accumulating them
      // until the suite stops the browser. This is what keeps a suite
      // this size from handing the next file a stale element handle.
      restart: "context",
    },
    Decision: { mode: decisionMode },
    ConsoleErrors: { require: "./console_errors.js" },
  },

  plugins: {
    // No retryFailedStep, deliberately. A step-level retry re-runs
    // navigation, and the mock receiver's live-tail fixture is sticky:
    // once the SSE stream has been served, the run flips to terminal and
    // a re-navigation renders a completed run with no log section, so the
    // live-tail scenario can never recover. The cold-compile class this
    // plugin would cover is handled by the bootstrap warm-up plus a 60s
    // navigation timeout; the scenarios that need a click retry do it
    // explicitly (see clickUntilUrl in support.js).
    screenshot: { enabled: true, on: "fail" },
    // Registered so `-p aiTrace` can capture model calls when a key is
    // present; off by default so a keyless run writes nothing.
    aiTrace: { enabled: false },
  },

  ai: {
    decisionModel: {
      model: openrouter.evaluationModel("typesafe/jev-1.13"),
      confidence: 0.7,
    },
  },

  webServer: [
    {
      command: "node e2e/mock-receiver.mjs",
      url: "http://127.0.0.1:8080/api/me/tenants",
      cwd: "..",
      timeout: 20000,
    },
    {
      command: "pnpm dev:e2e",
      url: "http://localhost:3003",
      cwd: "..",
      timeout: 180000,
    },
  ],
};
