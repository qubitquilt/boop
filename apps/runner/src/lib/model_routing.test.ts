// BOOP-309: the diff-size routing tests.
//
// The router is a pure function, so these pin its contract: the
// band order, the ceiling, the parsing of the configured table, and
// the rule that a malformed table routes nothing rather than
// routing on a fiction.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseRoutingBands,
  routeByDiffSize,
  routingLensRow,
  type RoutingBand,
} from "./model_routing.ts";

const bands: RoutingBand[] = [
  { name: "small", maxFiles: 5, maxHunks: 20, maxChangedLines: 200, model: "cheap/model" },
  { name: "medium", maxFiles: 30, maxHunks: 120, maxChangedLines: 1200, model: "mid/model" },
  { name: "large", maxFiles: 200, maxHunks: 800, maxChangedLines: 8000, model: "strong/model" },
];

test("a small diff lands in the small band", () => {
  const decision = routeByDiffSize({ files: 2, hunks: 5, changedLines: 40 }, bands);
  assert.equal(decision?.band, "small");
  assert.equal(decision?.model, "cheap/model");
  assert.match(decision?.reason ?? "", /2 files, 5 hunks, 40 changed lines/);
});

test("a diff that outgrows a band lands in the next one", () => {
  const decision = routeByDiffSize({ files: 10, hunks: 40, changedLines: 500 }, bands);
  assert.equal(decision?.band, "medium");
  assert.equal(decision?.model, "mid/model");
});

test("a diff larger than every band lands in the ceiling band", () => {
  const decision = routeByDiffSize({ files: 900, hunks: 9000, changedLines: 90000 }, bands);
  assert.equal(decision?.band, "large");
  assert.equal(decision?.model, "strong/model");
  assert.match(decision?.reason ?? "", /exceed every band/);
});

test("every limit counts: one over the band moves to the next one", () => {
  assert.equal(routeByDiffSize({ files: 5, hunks: 20, changedLines: 200 }, bands)?.band, "small");
  assert.equal(routeByDiffSize({ files: 6, hunks: 20, changedLines: 200 }, bands)?.band, "medium");
  assert.equal(routeByDiffSize({ files: 5, hunks: 21, changedLines: 200 }, bands)?.band, "medium");
  assert.equal(routeByDiffSize({ files: 5, hunks: 20, changedLines: 201 }, bands)?.band, "medium");
});

test("no table means no routing", () => {
  assert.equal(routeByDiffSize({ files: 1, hunks: 1, changedLines: 1 }, null), null);
  assert.equal(routeByDiffSize({ files: 1, hunks: 1, changedLines: 1 }, []), null);
});

test("the band table parses from its JSON form", () => {
  const parsed = parseRoutingBands(
    JSON.stringify([
      { band: "small", max_files: 5, max_hunks: 20, max_changed_lines: 200, model: "cheap/model" },
    ]),
  );
  assert.deepEqual(parsed?.bands, [
    { name: "small", maxFiles: 5, maxHunks: 20, maxChangedLines: 200, model: "cheap/model" },
  ]);
  assert.deepEqual(parsed?.dropped, []);
});

test("a malformed or unusable table routes nothing", () => {
  assert.equal(parseRoutingBands(undefined), null);
  assert.equal(parseRoutingBands(""), null);
  // A table that is there but unusable comes back with the reason,
  // so the caller can report it: a malformed table must not look
  // like "routing is off".
  const malformed = parseRoutingBands("{not json");
  assert.equal(malformed?.bands.length, 0);
  assert.match(malformed?.error ?? "", /JSON/);
  const notATable = parseRoutingBands("{}");
  assert.equal(notATable?.bands.length, 0);
  assert.match(notATable?.error ?? "", /array/);
  assert.equal(parseRoutingBands("[]")?.bands.length, 0);
  // A band without a model cannot name a model to route to.
  // A table whose every band is unusable is not "no table": it is a
  // table with reasons. The caller logs them.
  const unusable = parseRoutingBands('[{"band":"small","max_files":1,"max_hunks":1,"max_changed_lines":1}]');
  assert.equal(unusable?.bands.length, 0);
  assert.equal(unusable?.dropped.length, 1);
  // A band with an unusable limit is dropped, not repaired.
  const nonNumeric = parseRoutingBands('[{"model":"m","max_files":"five","max_hunks":1,"max_changed_lines":1}]');
  assert.equal(nonNumeric?.bands.length, 0);
  assert.match(nonNumeric?.dropped[0]?.reason ?? "", /limit/);
  const negative = parseRoutingBands('[{"model":"m","max_files":-1,"max_hunks":1,"max_changed_lines":1}]');
  assert.equal(negative?.bands.length, 0);
  assert.match(negative?.dropped[0]?.reason ?? "", /limit/);
});

test("a table with one broken band keeps the good ones and names the drop", () => {
  const parsed = parseRoutingBands(
    JSON.stringify([
      { band: "small", max_files: 5, max_hunks: 20, max_changed_lines: 200, model: "cheap/model" },
      { band: "broken", max_files: 5 },
    ]),
  );
  assert.equal(parsed?.bands.length, 1);
  assert.equal(parsed?.bands[0]?.name, "small");
  // A dropped band is not a detail: the survivor becomes the
  // ceiling for every oversized diff.
  assert.equal(parsed?.dropped.length, 1);
  assert.equal(parsed?.dropped[0]?.index, 1);
  assert.match(parsed?.dropped[0]?.reason ?? "", /model|limit/);
});

test("a band without a name is named after its model", () => {
  const parsed = parseRoutingBands('[{"max_files":1,"max_hunks":1,"max_changed_lines":1,"model":"m"}]');
  assert.equal(parsed?.bands[0]?.name, "m");
});

test("the bands are sorted smallest-first, whatever order the table is in", () => {
  // The table's order must not decide which model serves which
  // diff: an operator who writes the table largest-first would
  // otherwise send a one-file diff to the strongest model.
  const parsed = parseRoutingBands(
    JSON.stringify([
      { band: "large", max_files: 200, max_hunks: 800, max_changed_lines: 8000, model: "strong/model" },
      { band: "small", max_files: 5, max_hunks: 20, max_changed_lines: 200, model: "cheap/model" },
    ]),
  );
  assert.deepEqual(parsed?.bands.map((b) => b.name), ["small", "large"]);
  const decision = routeByDiffSize({ files: 1, hunks: 1, changedLines: 1 }, parsed?.bands);
  assert.equal(decision?.band, "small");
  assert.equal(decision?.model, "cheap/model");
});

test("an unmeasurable size routes nowhere", () => {
  // Zero satisfies every band's limits, so a size nobody measured
  // must not land in the cheapest band.
  assert.equal(routeByDiffSize({ files: null, hunks: 0, changedLines: 0 }, bands), null);
  assert.equal(routeByDiffSize({ files: 1, hunks: undefined, changedLines: 1 }, bands), null);
  assert.equal(routeByDiffSize({ files: 1, hunks: 1, changedLines: -5 }, bands), null);
});

test("the survivor of a dropped band is the ceiling (BOOP-309)", () => {
  // The comment says the survivor becomes the ceiling for every
  // oversized diff. A change that used the first band as the
  // ceiling would stay green without this — so two bands survive,
  // and the ceiling is the larger of them.
  const parsed = parseRoutingBands(
    JSON.stringify([
      { band: "small", max_files: 5, max_hunks: 20, max_changed_lines: 200, model: "cheap/model" },
      { band: "large", max_files: 200, max_hunks: 800, max_changed_lines: 8000, model: "strong/model" },
      { band: "broken", max_files: 5, max_hunks: 20, max_changed_lines: 200 },
    ]),
  );
  assert.equal(parsed?.dropped.length, 1);
  assert.match(parsed?.dropped[0]?.reason ?? "", /model|limit/);
  assert.equal(parsed?.bands.length, 2);
  const decision = routeByDiffSize(
    { files: 900, hunks: 9000, changedLines: 90000 },
    parsed?.bands,
  );
  assert.equal(decision?.band, "large", "the largest survivor is the ceiling");
  assert.match(decision?.reason ?? "", /exceed every band/);
});

test("a table whose every band is unusable keeps its reasons (BOOP-309)", () => {
  // A table written with `maxFiles` instead of `max_files` drops
  // every band. The operator has to see why: a bare null says
  // nothing, and "routing is off" and "your table is wrong" look
  // the same from the run.
  const parsed = parseRoutingBands(
    JSON.stringify([{ band: "small", maxFiles: 5, maxHunks: 20, maxChangedLines: 200, model: "cheap/model" }]),
  );
  assert.equal(parsed?.bands.length, 0);
  assert.equal(parsed?.dropped.length, 1);
  assert.match(parsed?.dropped[0]?.reason ?? "", /limit/);
});

test("the routing row rides the decisions channel and costs nothing", () => {
  const decision = routeByDiffSize({ files: 2, hunks: 5, changedLines: 40 }, bands)!;
  const row = routingLensRow(decision);
  assert.equal(row.lens, "decisions:model_routing");
  assert.equal(row.model, "cheap/model");
  assert.equal(row.provider, "cheap");
  assert.equal(row.costUsd, 0);
  assert.equal(row.inputTokens, 0);
  assert.equal(row.stepCount, 0);
});

test("the routing row records the model the way the other rows do", () => {
  // The other lens rows strip the OpenRouter prefix, so a row
  // spelled "openrouter/vendor/cheap-model" must not sit beside
  // them with the prefix still on.
  const decision = routeByDiffSize({ files: 2, hunks: 5, changedLines: 40 }, [
    { name: "small", maxFiles: 5, maxHunks: 20, maxChangedLines: 200, model: "openrouter/vendor/cheap-model" },
  ])!;
  const row = routingLensRow(decision);
  assert.equal(row.model, "vendor/cheap-model");
  assert.equal(row.provider, "openrouter");
});
