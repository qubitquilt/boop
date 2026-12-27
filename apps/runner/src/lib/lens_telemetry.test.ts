// The lens telemetry rules: what counts as a lens that contributed
// to the review, and how two rows for one lens fold into one.

import { test } from "node:test";
import assert from "node:assert/strict";

import { lensContributed, sumTelemetryInto } from "./lens_telemetry.ts";
import type { LensTelemetry } from "../types.ts";

function row(over: Partial<LensTelemetry> = {}): LensTelemetry {
  return {
    lens: "correctness",
    model: "z-ai/glm-5.3",
    provider: "openrouter",
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    stepCount: 0,
    ...over,
  };
}

test("a failed attempt's spend row is not a lens that contributed", () => {
  assert.equal(lensContributed(row()), true);
  assert.equal(lensContributed(row({ failed: false })), true);
  assert.equal(lensContributed(row({ failed: true })), false);
});

test("summing two rows for one lens adds every usage field", () => {
  const existing = row({ inputTokens: 11, outputTokens: 3, reasoningTokens: 8 });
  const other = row({
    inputTokens: 5,
    outputTokens: 2,
    reasoningTokens: 1,
    cacheReadTokens: 4,
    cacheWriteTokens: 6,
    costUsd: 0.25,
    stepCount: 2,
  });
  sumTelemetryInto(existing, other);
  assert.equal(existing.inputTokens, 16);
  assert.equal(existing.outputTokens, 5);
  assert.equal(existing.reasoningTokens, 9);
  assert.equal(existing.cacheReadTokens, 4);
  assert.equal(existing.cacheWriteTokens, 6);
  assert.equal(existing.costUsd, 0.25);
  assert.equal(existing.stepCount, 2);
});

test("the failed mark is an AND: a lens that failed once and ran once contributed", () => {
  const failed = row({ failed: true });
  const ran = row();
  sumTelemetryInto(failed, ran);
  assert.notEqual(failed.failed, true, "one successful attempt contributed");
  // A later failure does not put the mark back: the lens
  // contributed, and the merged row says so.
  sumTelemetryInto(failed, row({ failed: true }));
  assert.notEqual(failed.failed, true);
});

test("a lens every attempt failed stays marked", () => {
  const failed = row({ failed: true });
  sumTelemetryInto(failed, row({ failed: true }));
  assert.equal(failed.failed, true);
});

test("summing a row into a failed row keeps the mark until a run clears it", () => {
  const existing = row({ failed: true });
  sumTelemetryInto(existing, row({ failed: true }));
  assert.equal(existing.failed, true);
  sumTelemetryInto(existing, row());
  assert.notEqual(existing.failed, true);
});

test("lensContributed rejects nullish rows", () => {
  assert.equal(lensContributed(undefined), false);
  assert.equal(lensContributed(null), false);
});

test("the partial mark is an OR: folding a partial row keeps partial set", () => {
  const normal = row();
  sumTelemetryInto(normal, row({ partial: true }));
  assert.equal(normal.partial, true);

  const partial = row({ partial: true });
  sumTelemetryInto(partial, row());
  assert.equal(partial.partial, true);
});
