import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import ConsoleErrors from "./console_errors.js";
import { expectedChromium409, waitForChromium409 } from "./tenant-console-policy.js";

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
    await assert.doesNotReject(() => scenario({ I: harness() }));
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

// Unit contract only: this feeds copied text to the gate, not a browser.
// The CodeceptJS duplicate-trigger scenario separately checks real events.
test("only the duplicate gate accepts copied 409 text (browser listener not exercised)", async () => {
  const input = { text: expectedChromium409 };
  await duplicateScenario({ I: harness(input) });
  await assert.rejects(titleScenario({ I: harness(input) }), /Unexpected console errors/);
});

for (const messages of [[], [resource(404, "Not Found")]]) {
  test(`the emission wait rejects missing or wrong text: ${JSON.stringify(messages)}`, async () => {
    await assert.rejects(
      waitForChromium409(messages, { timeoutMs: 0 }),
      /Missing Chromium 409 console message/,
    );
  });
}

test("the emission wait accepts an already delivered message", async () => {
  await assert.doesNotReject(() =>
    waitForChromium409([expectedChromium409], { timeoutMs: 0 }),
  );
});

test("the emission wait accepts console delivery after the check starts", async () => {
  const messages = [];
  const pending = waitForChromium409(messages);
  // The helper has yielded to wait for delivery, as the browser can do.
  messages.push(expectedChromium409);
  await assert.doesNotReject(() => pending);
});
