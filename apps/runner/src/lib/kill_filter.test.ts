import { test } from "node:test";
import assert from "node:assert/strict";

import { killFilter } from "./kill_filter.ts";
import type { Finding } from "../types.ts";

function finding(overrides: Partial<Finding>): Finding {
  return {
    id: "f",
    expert: "x",
    severity: "info",
    title: "title",
    body: "a body with at least five words here",
    ...overrides,
  };
}

test("killFilter: drops findings with no path:line", () => {
  const out = killFilter([
    finding({ id: "ok", path: "a.ts", line: 1 }),
    finding({ id: "no-path", line: 1 }),
    finding({ id: "no-line", path: "a.ts" }),
  ]);
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].id, "ok");
  assert.equal(out.rejected.length, 2);
  const reasons = out.rejected.map((f) => f.rejected_reason).sort();
  assert.deepEqual(reasons, ["no path:line", "no path:line"]);
});

test("killFilter: drops findings with body under 5 words", () => {
  const out = killFilter([
    finding({ id: "ok", body: "five words is the minimum threshold here", path: "a.ts", line: 1 }),
    finding({ id: "short1", body: "tiny", path: "b.ts", line: 2 }),
  ]);
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].id, "ok");
  assert.equal(out.rejected.length, 1);
  assert.match(out.rejected[0].rejected_reason || "", /body under 5 words/);
});

test("killFilter: keeps findings with longer bodies", () => {
  const long = "this is a sufficiently long body that the kill filter will keep";
  const out = killFilter([
    finding({ id: "ok", body: long, path: "a.ts", line: 1 }),
  ]);
  assert.equal(out.findings.length, 1);
  assert.equal(out.rejected.length, 0);
});

test("killFilter: empty input is a no-op", () => {
  const out = killFilter([]);
  assert.equal(out.findings.length, 0);
  assert.equal(out.rejected.length, 0);
  assert.equal(out.keptCount, 0);
  assert.equal(out.rejectedCount, 0);
});

test("killFilter: tallies emitted = kept + rejected", () => {
  const out = killFilter([
    finding({ id: "1", path: "a.ts", line: 1 }),
    finding({ id: "2" }),
    finding({ id: "3", body: "tiny" }),
  ]);
  assert.equal(out.keptCount, 1);
  assert.equal(out.rejectedCount, 2);
});