import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewHeader } from "./review-header.ts";

// Keep lockstep with apps/receiver/internal/github/review_header_test.go
test("reviewHeader matches receiver ReviewSummaryHeader fixtures", () => {
  assert.equal(reviewHeader(0), "## Boop review");
  assert.equal(reviewHeader(1), "## Boop review");
  assert.equal(reviewHeader(undefined), "## Boop review");
  assert.equal(reviewHeader(null), "## Boop review");
  assert.equal(reviewHeader(2), "## Boop re-review #2");
  assert.equal(reviewHeader(3), "## Boop re-review #3");
  assert.equal(reviewHeader(10), "## Boop re-review #10");
});
