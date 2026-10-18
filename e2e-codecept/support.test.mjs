import assert from "node:assert/strict";
import { test } from "node:test";

import { gotoTolerant, seeKpi, unauthenticatedWarmUpLanding } from "./support.js";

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

test("warm-up auth accepts a landing on the target", () => {
  assert.equal(unauthenticatedWarmUpLanding(200, "http://localhost:3001/"), null);
  assert.equal(unauthenticatedWarmUpLanding(200, "http://localhost:3002/t/acme/home"), null);
});

test("warm-up auth rejects 401 and 403", () => {
  assert.equal(unauthenticatedWarmUpLanding(401, "http://localhost:3001/"), "/");
  assert.equal(unauthenticatedWarmUpLanding(403, "http://localhost:3001/"), "/");
});

test("warm-up auth rejects /login and scoped login landings", () => {
  assert.equal(unauthenticatedWarmUpLanding(200, "http://localhost:3001/login"), "/login");
  assert.equal(
    unauthenticatedWarmUpLanding(200, "http://localhost:3002/t/acme/login"),
    "/t/acme/login",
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

test("seeKpi accepts the card's value", async () => {
  const page = fakeKpiPage([{ label: "Reviews today", value: "7" }]);
  await seeKpi(fakeIForPage(page), "Reviews today", "7", { timeoutMs: 30 });
});
