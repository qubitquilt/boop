import assert from "node:assert/strict";
import { test } from "node:test";

import {
  dontSeeTextLoose,
  gotoTolerant,
  seeElementWithin,
  seeKpi,
} from "./support.js";

/**
 * Pins gotoTolerant's tolerate/rethrow boundary. Without this, the
 * exact-path check could be reverted to `startsWith` and every CI check
 * would still pass, silently re-admitting the root-"/"-accepts-"/login"
 * regression.
 *
 * No browser: `usePlaywrightTo` hands the callback a fake page.
 */

function fakeI(gotoError, landedUrl) {
  return {
    usePlaywrightTo: async (_description, fn) =>
      fn({
        page: {
          goto: async () => {
            throw gotoError;
          },
          url: () => landedUrl,
        },
      }),
  };
}

const timeoutError = () => new Error("page.goto: Timeout 60000ms exceeded.");

test("tolerates a committed navigation whose domcontentloaded stalls", async () => {
  const I = fakeI(timeoutError(), "http://localhost:3001/runs?status=failed");
  // Query strings are not part of the path comparison.
  await gotoTolerant(I, "http://localhost:3001/runs");
});

test("rethrows when the timeout landed on a different path", async () => {
  const I = fakeI(timeoutError(), "http://localhost:3001/login");
  await assert.rejects(() => gotoTolerant(I, "http://localhost:3001/"), /Timeout/);
});

test("rethrows when the timeout landed on the same path at another origin", async () => {
  const I = fakeI(timeoutError(), "http://localhost:3002/tenants");
  await assert.rejects(
    () => gotoTolerant(I, "http://localhost:3001/tenants"),
    /Timeout/,
  );
});

test("rethrows when the timeout landed on a scoped login path", async () => {
  const I = fakeI(timeoutError(), "http://localhost:3002/t/acme/login");
  await assert.rejects(
    () => gotoTolerant(I, "http://localhost:3002/t/acme/home"),
    /Timeout/,
  );
});

test("rethrows a non-timeout navigation error", async () => {
  // Land on the target: otherwise the origin check alone would rethrow
  // and deleting the /Timeout classification would leave this green.
  const I = fakeI(new Error("net::ERR_CONNECTION_REFUSED"), "http://localhost:3001/");
  await assert.rejects(
    () => gotoTolerant(I, "http://localhost:3001/"),
    /ERR_CONNECTION_REFUSED/,
  );
});

function fakeKpiPage(cards) {
  return {
    getByTestId: (id) => {
      if (id !== "kpi-card") throw new Error(`unexpected test id ${id}`);
      return {
        filter: ({ hasText }) => {
          const matches = cards.filter((card) => card.label === hasText);
          return {
            count: async () => matches.length,
            getByTestId: (valueId) => {
              if (valueId !== "kpi-value") {
                throw new Error(`unexpected value test id ${valueId}`);
              }
              return { innerText: async () => matches[0]?.value ?? "" };
            },
          };
        },
      };
    },
    waitForTimeout: async () => {},
  };
}

function fakeIForPage(page) {
  return { usePlaywrightTo: async (_description, fn) => fn({ page }) };
}

test("seeKpi rejects a card that never reaches the value", async () => {
  const page = fakeKpiPage([{ label: "Reviews today", value: "—" }]);
  await assert.rejects(
    () => seeKpi(fakeIForPage(page), "Reviews today", "7", { timeoutMs: 30 }),
    /did not reach/,
  );
});

test("seeKpi rejects two cards matching one label", async () => {
  const page = fakeKpiPage([
    { label: "Reviews today", value: "7" },
    { label: "Reviews today", value: "7" },
  ]);
  await assert.rejects(
    () => seeKpi(fakeIForPage(page), "Reviews today", "7", { timeoutMs: 30 }),
    /2 matching cards/,
  );
});

test("seeKpi honors the positional timeout", async () => {
  const start = Date.now();
  const card = {
    count: async () => 1,
    getByTestId: () => ({
      innerText: async () => (Date.now() - start >= 100 ? "7" : "—"),
    }),
  };
  const page = {
    getByTestId: () => ({ filter: () => card }),
    waitForTimeout: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  // The value appears at 100ms. A 30ms positional budget must reject;
  // reverting the normalization to the 15s default would resolve.
  await assert.rejects(
    () => seeKpi(I, "Reviews today", "7", 30),
    /did not reach/,
  );
});

test("seeKpi accepts a timeout key", async () => {
  const start = Date.now();
  const card = {
    count: async () => 1,
    getByTestId: () => ({
      innerText: async () => (Date.now() - start >= 100 ? "7" : "—"),
    }),
  };
  const page = {
    getByTestId: () => ({ filter: () => card }),
    waitForTimeout: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.rejects(
    () => seeKpi(I, "Reviews today", "7", { timeout: 30 }),
    /did not reach/,
  );
});

test("seeKpi accepts the card's value", async () => {
  const page = fakeKpiPage([{ label: "Reviews today", value: "7" }]);
  await seeKpi(fakeIForPage(page), "Reviews today", "7", { timeoutMs: 30 });
});

function fakeElementPage({ fail } = {}) {
  const calls = [];
  return {
    calls,
    locator: () => ({
      first: () => ({
        waitFor: async (opts) => {
          calls.push(opts);
          if (fail === "timeout") {
            throw new Error("locator.waitFor: Timeout 15000ms exceeded.");
          }
          if (fail === "invalid") {
            throw new Error("Error: Invalid selector");
          }
        },
      }),
    }),
  };
}

test("seeElementWithin waits for visible with the 15s default", async () => {
  const page = fakeElementPage();
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await seeElementWithin(I, "#thing");
  assert.deepEqual(page.calls[0], { state: "visible", timeout: 15000 });
});

test("seeElementWithin rethrows a non-timeout cause", async () => {
  const page = fakeElementPage({ fail: "invalid" });
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.rejects(() => seeElementWithin(I, "#thing"), /Invalid selector/);
});

test("seeElementWithin names the selector on a timeout", async () => {
  const page = fakeElementPage({ fail: "timeout" });
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.rejects(() => seeElementWithin(I, "#thing"), /#thing/);
});

test("dontSeeTextLoose fails when the text appears during the window", async () => {
  let calls = 0;
  const page = {
    locator: () => ({
      first: () => ({
        getByText: () => ({ count: async () => (++calls > 2 ? 1 : 0) }),
      }),
    }),
    waitForTimeout: async () => {},
  };
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.rejects(
    () => dontSeeTextLoose(I, "model", { timeoutMs: 100 }),
    /unexpected text/,
  );
});
