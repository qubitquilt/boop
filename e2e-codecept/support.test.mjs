import assert from "node:assert/strict";
import { test } from "node:test";

import {
  dontSeeTextLoose,
  gotoTolerant,
  acmeRunSlicePaths,
  seeElementVisible,
  seeKpi,
  seeTextLoose,
  signInTenant,
  signInTenantOn,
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
  await assert.doesNotReject(() => gotoTolerant(I, "http://localhost:3001/runs"));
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

/**
 * How long the fake takes to reveal the value.
 *
 * It has to sit far beyond the 30ms budget these tests use. At 100ms the
 * test only passed because one loop iteration finished inside 100ms,
 * and under CI load it does not — the value appeared before the budget
 * ran out and the helper resolved instead of rejecting. The budget is
 * what is under test, not the scheduler.
 */
const FLIP_MS = 3000;

test("seeKpi honors the positional timeout", async () => {
  const start = Date.now();
  const card = {
    count: async () => 1,
    getByTestId: () => ({
      innerText: async () => (Date.now() - start >= FLIP_MS ? "7" : "—"),
    }),
  };
  const page = {
    getByTestId: () => ({ filter: () => card }),
    waitForTimeout: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  // The value appears at FLIP_MS. A 30ms positional budget must reject;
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
      innerText: async () => (Date.now() - start >= FLIP_MS ? "7" : "—"),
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
  await assert.doesNotReject(() =>
    seeKpi(fakeIForPage(page), "Reviews today", "7", { timeoutMs: 30 }),
  );
});

function fakeElementPage({ fail, within = false } = {}) {
  const calls = [];
  const leaf = {
    waitFor: async (opts) => {
      calls.push(opts);
      if (fail === "timeout") {
        throw new Error("locator.waitFor: Timeout 15000ms exceeded.");
      }
      if (fail === "invalid") {
        throw new Error("Error: Invalid selector");
      }
    },
  };
  // The helper narrows with `.filter({ visible: true })` before `.first()`
  // so a hidden responsive twin cannot satisfy a visibility assertion.
  // The fake locator has to support both calls — this is what the 2026-10-28
  // CI run caught: the browser code was right, the fake was not.
  const locator = {
    filter: () => ({ first: () => leaf }),
    first: () => (within ? scope : leaf),
  };
  const scope = { locator: () => locator };
  return {
    calls,
    locator: () => locator,
  };
}

test("seeElementVisible waits for visible with the 15s default", async () => {
  const page = fakeElementPage();
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await seeElementVisible(I, "#thing");
  assert.deepEqual(page.calls[0], { state: "visible", timeout: 15000 });
});

test("seeElementVisible scopes to within", async () => {
  const page = fakeElementPage({ within: true });
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await seeElementVisible(I, "#thing", { within: "#scope" });
  assert.deepEqual(page.calls[0], { state: "visible", timeout: 15000 });
});

test("seeElementVisible rethrows a non-timeout cause", async () => {
  const page = fakeElementPage({ fail: "invalid" });
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.rejects(() => seeElementVisible(I, "#thing"), /Invalid selector/);
});

test("seeElementVisible names the selector on a timeout", async () => {
  const page = fakeElementPage({ fail: "timeout" });
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.rejects(() => seeElementVisible(I, "#thing"), /#thing/);
});

test("dontSeeTextLoose fails when the text appears during the window", async () => {
  let calls = 0;
  const scope = {
    waitFor: async () => {},
    getByText: () => ({ count: async () => (++calls > 2 ? 1 : 0) }),
  };
  const page = {
    locator: () => ({ first: () => scope }),
    waitForTimeout: async () => {},
  };
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.rejects(
    () => dontSeeTextLoose(I, "model", { timeoutMs: 100 }),
    /unexpected text/,
  );
});

test("dontSeeTextLoose resolves when the text stays absent", async () => {
  const scope = {
    waitFor: async () => {},
    getByText: () => ({ count: async () => 0 }),
  };
  const page = {
    locator: () => ({ first: () => scope }),
    waitForTimeout: async () => {},
  };
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.doesNotReject(() => dontSeeTextLoose(I, "model", { timeoutMs: 0 }));
});

test("dontSeeTextLoose fails when the scope is absent", async () => {
  const scope = {
    waitFor: async () => {
      throw new Error("locator.waitFor: Timeout 100ms exceeded.");
    },
  };
  const page = {
    locator: () => ({ first: () => scope }),
    waitForTimeout: async () => {},
  };
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.rejects(
    () => dontSeeTextLoose(I, "model", { within: "#missing", timeoutMs: 100 }),
    /absence scope not found/,
  );
});

function fakeTextPage({ fail } = {}) {
  const leaf = {
    waitFor: async () => {
      if (fail === "timeout") {
        throw new Error("locator.waitFor: Timeout 15000ms exceeded.");
      }
      if (fail === "invalid") {
        throw new Error("Error: Invalid selector");
      }
    },
  };
  return {
    getByText: () => ({
      // seeTextLoose narrows to visible matches first, same as the
      // element helper. The fake has to implement `.filter` too.
      filter: () => ({ first: () => leaf }),
      first: () => leaf,
    }),
  };
}

test("seeTextLoose rethrows a non-timeout cause", async () => {
  const page = fakeTextPage({ fail: "invalid" });
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.rejects(() => seeTextLoose(I, "x"), /Invalid selector/);
});

test("seeTextLoose names the missing text on a timeout", async () => {
  const page = fakeTextPage({ fail: "timeout" });
  const I = { usePlaywrightTo: async (_description, fn) => fn({ page }) };
  await assert.rejects(() => seeTextLoose(I, "x"), /x/);
});

/** Stub the mock log endpoint so the guard branches run without a server. */
function stubFetch(response) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => response;
  return () => {
    globalThis.fetch = real;
  };
}

test("a failed log read names the label and status", async () => {
  const restore = stubFetch({
    ok: false,
    status: 503,
    json: async () => ({ error: "unavailable" }),
  });
  try {
    await assert.rejects(
      acmeRunSlicePaths("the run open"),
      /the run open: the mock request log answered 503/,
    );
  } finally {
    restore();
  }
});

test("a log body without a requests array is rejected", async () => {
  const restore = stubFetch({ ok: true, status: 200, json: async () => ({}) });
  try {
    await assert.rejects(
      acmeRunSlicePaths("the findings switch"),
      /the findings switch: the mock request log returned no requests array/,
    );
  } finally {
    restore();
  }
});

test("signInTenantOn and signInTenant mint the same tenant cookie", async () => {
  const calls = [];
  const actor = {
    setCookie: async (cookie) => {
      calls.push(cookie);
    },
  };
  await signInTenantOn(actor, "beta");
  await signInTenant(actor);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].name, "boop_session");
  assert.equal(calls[0].domain, "localhost");
  assert.equal(calls[0].path, "/");
  assert.equal(calls[1].name, "boop_session");
  for (const cookie of calls) {
    const claims = JSON.parse(Buffer.from(cookie.value.split(".")[1], "base64url").toString());
    assert.deepEqual(claims.tenants, [{ id: cookie === calls[0] ? "beta" : "acme", role: "admin" }]);
  }
});

test("a good log is deduped and narrowed to the run", async () => {
  const restore = stubFetch({
    ok: true,
    status: 200,
    json: async () => ({
      requests: [
        { path: "/api/tenants/acme/runs/run-99" },
        { path: "/api/tenants/acme/runs/run-99" },
        { path: "/api/tenants/acme/runs/run-99/findings" },
        { path: "/api/tenants/acme/runs/run-990" },
        { path: "/api/tenants/acme/runs/run-990/findings" },
        { path: "/api/tenants/acme/runs" },
        { path: "/api/tenants/acme" },
      ],
    }),
  });
  try {
    assert.deepEqual(await acmeRunSlicePaths(), [
      "/api/tenants/acme/runs/run-99",
      "/api/tenants/acme/runs/run-99/findings",
      "/api/tenants/acme/runs",
    ]);
  } finally {
    restore();
  }
});
