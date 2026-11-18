import { describe, expect, test } from "bun:test";
import { waitedLabel } from "./run-time";

// BOOP-547 review: the tenant API test seeds enqueued_at and checks
// only run IDs, while the dashboard's wait label depends on both the
// waiting status and enqueued_at. If the response drops that
// timestamp the status tests still pass and the table falls back to
// "waiting". This pins the rendering half of that composition; the
// receiver test pins the response half.
describe("waitedLabel", () => {
  const now = Date.parse("2026-07-01T12:00:00.000Z");

  test("renders the elapsed wait from enqueued_at", () => {
    expect(
      waitedLabel({ enqueued_at: "2026-07-01T11:58:30.000Z" }, now),
    ).toBe("waited · 1m 30s");
  });

  test("falls back to waiting without enqueued_at", () => {
    expect(waitedLabel({}, now)).toBe("waiting");
    expect(waitedLabel({ enqueued_at: null }, now)).toBe("waiting");
  });

  test("needs a mounted clock to render a wait", () => {
    expect(waitedLabel({ enqueued_at: "2026-07-01T11:58:30.000Z" }, null)).toBe("waiting");
  });
});
