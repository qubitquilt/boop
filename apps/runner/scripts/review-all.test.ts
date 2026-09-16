// Tests for the review-all queue parsing (scripts/review-all.ts).

import { test } from "node:test";
import assert from "node:assert/strict";

import { parseSearchResults } from "./review-all.ts";

const fixture = JSON.stringify([
  {
    number: 24003,
    repository: { name: "product", nameWithOwner: "higharc/product" },
    title: "SHO-525: Fix stale palette thumbnails",
    url: "https://github.com/higharc/product/pull/24003",
  },
  {
    number: 23997,
    repository: { name: "product", nameWithOwner: "higharc/product" },
    title: "CFG-2640: roll back block behavior",
    url: "https://github.com/higharc/product/pull/23997",
  },
]);

test("parseSearchResults: maps gh search payload to owner/repo#N refs", () => {
  const queue = parseSearchResults(fixture);
  assert.equal(queue.length, 2);
  assert.deepEqual(
    queue.map((p) => p.ref),
    ["higharc/product#24003", "higharc/product#23997"],
  );
  assert.equal(queue[0].owner, "higharc");
  assert.equal(queue[0].repo, "product");
  assert.match(queue[0].title, /palette thumbnails/);
});

test("parseSearchResults: skips malformed rows, keeps the rest", () => {
  const raw = JSON.stringify([
    null,
    { number: "not-a-number", repository: { nameWithOwner: "a/b" } },
    { number: 5, repository: { nameWithOwner: "no-slash" } },
    { number: 0, repository: { nameWithOwner: "a/b" } },
    { repository: { nameWithOwner: "a/b" } },
    { number: 6, title: "ok", repository: { nameWithOwner: "a/b" } },
  ]);
  const queue = parseSearchResults(raw);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].ref, "a/b#6");
});

test("parseSearchResults: dedupes repeated rows (pagination races)", () => {
  const dup = JSON.stringify([fixture, fixture].map((s) => JSON.parse(s)).flat());
  const queue = parseSearchResults(dup);
  assert.equal(queue.length, 2);
});

test("parseSearchResults: non-JSON and non-array input → empty queue, no throw", () => {
  assert.deepEqual(parseSearchResults("gh: (EOF)"), []);
  assert.deepEqual(parseSearchResults('{"items": []}'), []);
  assert.deepEqual(parseSearchResults("[]"), []);
});
