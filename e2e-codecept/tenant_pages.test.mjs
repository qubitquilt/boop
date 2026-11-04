import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import ConsoleErrors from "./console_errors.js";

// Capture the real scenario callbacks. Like bootstrap.test.mjs, this tests
// the call site without starting a browser or the workspace servers.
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
  test(`${name} accepts a clean console`, async () => {
    await scenario({ I: harness() });
  });

  for (const input of [
    { text: resource(404, "Not Found") },
    { text: resource(500, "Internal Server Error") },
    { text: "net::ERR_CONNECTION_REFUSED" },
    { text: "application failed with status 409" },
    { exception: "TypeError: fixture render crashed" },
  ]) {
    test(`${name} rejects ${input.text ?? input.exception}`, async () => {
      await assert.rejects(scenario({ I: harness(input) }), /Unexpected console errors/);
    });
  }
}

test("only the duplicate trigger tolerates the mocked 409 resource message", async () => {
  const input = { text: resource(409, "Conflict") };
  await duplicateScenario({ I: harness(input) });
  await assert.rejects(titleScenario({ I: harness(input) }), /Unexpected console errors/);
});
