import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import ConsoleErrors from "./console_errors.js";

// Console-gate tests for tenant_pages_test.js, not browser assertions.
// Capture the real scenario callbacks without starting workspace servers.
// Synthetic negative messages below test regex shape. The positive 409
// literal is independently captured from Chromium, not built by resource().
// The duplicate-trigger CodeceptJS scenario exercises the real browser;
// run it through pnpm test:e2e tenant_pages_test.js.
const scenarios = new Map();
const originalFeature = globalThis.Feature;
const originalScenario = globalThis.Scenario;
try {
  globalThis.Feature = () => {};
  globalThis.Scenario = (name, fn) => scenarios.set(name, fn);
  await import("./tenant_pages_test.js");
} finally {
  globalThis.Feature = originalFeature;
  globalThis.Scenario = originalScenario;
}

const resource = (status, reason) =>
  `Failed to load resource: the server responded with a status of ${status} (${reason})`;

function harness({ text, exception } = {}) {
  const page = new EventEmitter();
  const helper = new ConsoleErrors({});
  Object.defineProperty(helper, "helpers", { value: { Playwright: { page } } });
  helper._before();
  if (text) {
    page.emit("console", { type: () => "error", text: () => text, args: () => [] });
  }
  if (exception) page.emit("pageerror", new Error(exception));
  return {
    // Only the console policy is under test. Browser rendering, routes,
    // navigation, and locators are exercised by the CodeceptJS suite.
    setCookie: async () => {},
    usePlaywrightTo: async () => {},
    waitForText: () => {},
    click: () => {},
    seeElement: () => {},
    seeNoConsoleErrors: (...patterns) => helper.seeNoConsoleErrors(...patterns),
  };
}

const titleScenario = scenarios.get("each tenant page carries a document title");
const duplicateScenario = scenarios.get("a duplicate 409 keeps the View run link");

for (const [name, scenario] of [["title loop", titleScenario], ["duplicate trigger", duplicateScenario]]) {
  test(`${name} console gate accepts a clean console`, async () => {
    await scenario({ I: harness() });
  });

  for (const input of [
    { text: resource(404, "Not Found") },
    { text: resource(500, "Internal Server Error") },
    { text: "net::ERR_CONNECTION_REFUSED" },
    { text: "application failed with status 409" },
    { exception: "TypeError: fixture render crashed" },
  ]) {
    test(`${name} console gate rejects ${input.text ?? input.exception}`, async () => {
      await assert.rejects(scenario({ I: harness(input) }), /Unexpected console errors/);
    });
  }
}

// Observed 2026-11-04 with Playwright 1.64.1 / Chromium 156.0.8078.4:
// a local HTTP server answered POST /api/tenants/acme/prs/qubitquilt/boop/357/review
// with 409 JSON; page.on('console') supplied this exact error text. The
// original capture log was not retained. The duplicate-trigger browser
// scenario now asserts this exact text against actual console events.
const observedChromium409 =
  "Failed to load resource: the server responded with a status of 409 (Conflict)";

test("only the duplicate console gate accepts the observed Chromium 409 message", async () => {
  const input = { text: observedChromium409 };
  await duplicateScenario({ I: harness(input) });
  await assert.rejects(titleScenario({ I: harness(input) }), /Unexpected console errors/);
});
